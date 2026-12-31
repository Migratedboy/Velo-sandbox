//go:build linux && arm64

package engine

const (
	auditArchAArch64 = 0xC00000B7
	sysPrctl         = 167
	sysSeccomp       = 277
	sysSocket        = 198
)

func seccompNativeArch() uint32 { return auditArchAArch64 }

// Linux arm64 (asm-generic) syscall numbers.
func deniedSyscalls() []uintptr {
	return []uintptr{
		// Network.
		// 198, // socket (allowed only for AF_UNIX via conditional)
		// 203, // connect
		// 202, // accept
		// 242, // accept4
		// 200, // bind
		// 201, // listen
		// 206, // sendto
		// 207, // recvfrom
		// 211, // sendmsg
		// 212, // recvmsg
		// 210, // shutdown
		// 208, // setsockopt
		// 209, // getsockopt
		// Mount and namespace changes.
		40,  // mount
		39,  // umount2
		41,  // pivot_root
		51,  // chroot
		97,  // unshare
		268, // setns
		// Tracing and kernel inspection.
		117, // ptrace
		270, // process_vm_readv
		271, // process_vm_writev
		272, // kcmp
		280, // bpf
		241, // perf_event_open
		282, // userfaultfd
		// Keys, modules, reboot, swap, time.
		219, // keyctl
		217, // add_key
		218, // request_key
		104, // kexec_load
		294, // kexec_file_load
		105, // init_module
		273, // finit_module
		106, // delete_module
		142, // reboot
		224, // swapon
		225, // swapoff
		89,  // acct
		170, // settimeofday
		112, // clock_settime
		171, // adjtimex
		266, // clock_adjtime
		// File handles and the new mount API.
		265, // open_by_handle_at
		264, // name_to_handle_at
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
		// Device nodes.
		33, // mknodat
	}
}
