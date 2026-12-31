//go:build darwin

package engine

import "syscall"

func darwinSysProcAttr() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{Setpgid: true}
}
