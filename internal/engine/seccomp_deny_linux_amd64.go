//go:build linux && amd64

package engine

const (
	auditArchX86_64 = 0xC000003E
	sysPrctl        = 157
	sysSeccomp      = 317
	sysSocket       = 41
)

func seccompNativeArch() uint32 { return auditArchX86_64 }

// Linux x86_64 syscall numbers. Constants are explicit because Go's syscall
// package no longer tracks newer Linux syscall numbers.
func deniedSyscalls() []uintptr {
	return []uintptr{
		// Network (no socket creation -> no outbound traffic).
		// 41,  // socket  (allowed only for AF_UNIX via conditional below)
		// 42,  // connect     (allowed: needed for local Unix sockets; AF_INET sockets cannot be created)
		// 43,  // accept
		// 288, // accept4
		// 49,  // bind
		// 50,  // listen
		// 44,  // sendto
		// 45,  // recvfrom
		// 46,  // sendmsg
		// 47,  // recvmsg
		// 48,  // shutdown
		// 54,  // setsockopt
		// 55,  // getsockopt
		// Mount and namespace changes.
		165, // mount
		166, // umount2
		155, // pivot_root
		161, // chroot
		272, // unshare
		308, // setns
		// Tracing and kernel inspection.
		101, // ptrace
		310, // process_vm_readv
		311, // process_vm_writev
		312, // kcmp
		321, // bpf
		298, // perf_event_open
		323, // userfaultfd
		// Keys, modules, reboot, swap, time.
		250, // keyctl
		248, // add_key
		249, // request_key
		246, // kexec_load
		320, // kexec_file_load
		175, // init_module
		313, // finit_module
		176, // delete_module
		169, // reboot
		167, // swapon
		168, // swapoff
		163, // acct
		164, // settimeofday
		227, // clock_settime
		159, // adjtimex
		305, // clock_adjtime
		// File handles and the new mount API.
		304, // open_by_handle_at
		303, // name_to_handle_at
		430, // fsopen
		431, // fsconfig
		432, // fsmount
		433, // fspick
		429, // move_mount
		428, // open_tree
		442, // mount_setattr
		// Async IO and fd passing.
		425, // io_uring_setup
		426, // io_uring_enter
		427, // io_uring_register
		438, // pidfd_getfd
		// Device nodes and raw IO ports.
		133, // mknod
		259, // mknodat
		173, // ioperm
		172, // iopl
	}
}
