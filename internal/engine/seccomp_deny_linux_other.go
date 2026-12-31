//go:build linux && !amd64 && !arm64

package engine

const (
	sysPrctl   = 0
	sysSeccomp = 0
	sysSocket  = 0
)

func seccompNativeArch() uint32 { return 0 }

func deniedSyscalls() []uintptr { return nil }
