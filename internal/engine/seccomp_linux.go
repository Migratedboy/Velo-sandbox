//go:build linux

package engine

import (
	"errors"
	"fmt"
	"syscall"
	"unsafe"
)

const (
	prSetNoNewPrivs    = 38
	prSetSeccomp       = 22
	seccompModeFilter  = 2
	bpfLD              = 0x00
	bpfW               = 0x00
	bpfABS             = 0x20
	bpfJMP             = 0x05
	bpfJEQ             = 0x10
	bpfK               = 0x00
	bpfRET             = 0x06
	seccompRetKillProc = 0x80000000
	seccompRetAllow    = 0x7fff0000
	seccompRetErrno    = 0x00050000
	seccompDataArchOff = 4
)

func prctlNoNewPrivs() error {
	if _, _, errno := syscall.Syscall6(sysPrctl, prSetNoNewPrivs, 1, 0, 0, 0, 0); errno != 0 {
		return fmt.Errorf("prctl(PR_SET_NO_NEW_PRIVS): %w", errno)
	}
	return nil
}

// installSeccomp blocks networking, mount/namespace changes, tracing, modules,
// io_uring, device-node creation, and other escape primitives.
// The filter is a denylist so normal runtimes (Node, Python, Bash) keep working.
func installSeccomp(allowNet bool) error {
	if err := prctlNoNewPrivs(); err != nil {
		return err
	}
	arch := seccompNativeArch()
	if arch == 0 {
		return errors.New("seccomp: unsupported architecture")
	}
	denied := deniedSyscalls()
	if len(denied) == 0 {
		return errors.New("seccomp: empty denylist for architecture")
	}
	if len(denied) > 100 {
		return fmt.Errorf("seccomp: denylist too large (%d entries)", len(denied))
	}

	filters := make([]syscall.SockFilter, 0, 4+3+2*len(denied)+2)
	// if arch != native -> kill process
	filters = append(filters,
		syscall.SockFilter{Code: bpfLD | bpfW | bpfABS, K: seccompDataArchOff},
		syscall.SockFilter{Code: bpfJMP | bpfJEQ | bpfK, Jt: 1, Jf: 0, K: arch},
		syscall.SockFilter{Code: bpfRET | bpfK, K: seccompRetKillProc},
		syscall.SockFilter{Code: bpfLD | bpfW | bpfABS, K: 0}, // nr
	)
	// Allow socket(2) domains: AF_UNIX always; AF_INET/AF_INET6 only when
	// networkAllow is set, so the sandbox can reach approved targets.
	if !allowNet {
		// Allow socket(2) only for AF_UNIX (local pipes/sockets); deny other domains.
		// seccomp_data.args[0] is at offset 16.
		const afUnix = 1
		filters = append(filters,
			syscall.SockFilter{Code: bpfJMP | bpfJEQ | bpfK, Jt: 0, Jf: 2, K: uint32(sysSocket)},
			syscall.SockFilter{Code: bpfLD | bpfW | bpfABS, K: 16}, // arg0 = domain
			syscall.SockFilter{Code: bpfJMP | bpfJEQ | bpfK, Jt: uint8(len(denied) + 1), Jf: uint8(len(denied) + 2), K: afUnix},
			syscall.SockFilter{Code: bpfLD | bpfW | bpfABS, K: 0}, // reload nr for denied checks
		)
	}
	// Layout after the checks: ALLOW, then ERRNO. A matching check jumps over
	// ALLOW (and later checks) directly to ERRNO; non-matches fall through to ALLOW.
	for i, nr := range denied {
		jumpToDeny := len(denied) - i
		filters = append(filters, syscall.SockFilter{
			Code: bpfJMP | bpfJEQ | bpfK,
			Jt:   uint8(jumpToDeny),
			Jf:   0,
			K:    uint32(nr),
		})
	}
	filters = append(filters,
		syscall.SockFilter{Code: bpfRET | bpfK, K: seccompRetAllow},
		syscall.SockFilter{Code: bpfRET | bpfK, K: seccompRetErrno | uint32(syscall.EPERM)},
	)

	prog := syscall.SockFprog{Len: uint16(len(filters)), Filter: &filters[0]}
	helperDebug("seccomp: installing %d filters (arch=%#x)", len(filters), arch)
	_, _, errno := syscall.Syscall(
		sysSeccomp,
		1, // SECCOMP_SET_MODE_FILTER
		0,
		uintptr(unsafe.Pointer(&prog)),
	)
	helperDebug("seccomp: syscall returned errno=%v", errno)
	if errno != 0 {
		return fmt.Errorf("seccomp(SECCOMP_SET_MODE_FILTER): %w", errno)
	}
	return nil
}
