//go:build linux

package engine

import (
	"errors"
	"fmt"
	"syscall"
	"unsafe"
)

const (
	sysLandlockCreateRuleset = 444
	sysLandlockAddRule       = 445
	sysLandlockRestrictSelf  = 446

	landlockCreateRulesetVersion = 1 << 0
	landlockRulePathBeneath      = 1

	llFSExecute    = 1 << 0
	llFSWriteFile  = 1 << 1
	llFSReadFile   = 1 << 2
	llFSReadDir    = 1 << 3
	llFSRemoveDir  = 1 << 4
	llFSRemoveFile = 1 << 5
	llFSMakeChar   = 1 << 6
	llFSMakeDir    = 1 << 7
	llFSMakeReg    = 1 << 8
	llFSMakeSock   = 1 << 9
	llFSMakeFifo   = 1 << 10
	llFSMakeBlock  = 1 << 11
	llFSMakeSym    = 1 << 12
	llFSRefer      = 1 << 13 // ABI 2
	llFSTruncate   = 1 << 14 // ABI 3

	openPathFlag = 0x200000 // O_PATH
)

var errLandlockUnavailable = errors.New("Landlock LSM is not available in this kernel")

type landlockRulesetAttr struct {
	HandledAccessFS uint64
}

// landlockPathBeneathAttr matches the packed kernel struct layout in its first 12 bytes.
type landlockPathBeneathAttr struct {
	AllowedAccess uint64
	ParentFD      int32
}

func landlockABI() (int, error) {
	r, _, errno := syscall.Syscall(sysLandlockCreateRuleset, 0, 0, landlockCreateRulesetVersion)
	if errno != 0 {
		if errno == syscall.ENOSYS || errno == syscall.EOPNOTSUPP {
			return 0, nil
		}
		return 0, errno
	}
	return int(r), nil
}

func addLandlockRule(rulesetFD int, path string, access uint64, required bool) error {
	fd, err := syscall.Open(path, openPathFlag|syscall.O_CLOEXEC, 0)
	if err != nil {
		if err == syscall.ENOENT && !required {
			return nil
		}
		return fmt.Errorf("open %s: %w", path, err)
	}
	defer syscall.Close(fd)
	attr := landlockPathBeneathAttr{AllowedAccess: access, ParentFD: int32(fd)}
	_, _, errno := syscall.Syscall6(
		sysLandlockAddRule,
		uintptr(rulesetFD),
		landlockRulePathBeneath,
		uintptr(unsafe.Pointer(&attr)),
		0, 0, 0,
	)
	if errno != 0 {
		return fmt.Errorf("landlock_add_rule %s: %w", path, errno)
	}
	return nil
}

// applyLandlock allows read/execute on runtime and system paths, and read/write
// on the overlay workspace and scratch tmpfs. Everything else is denied.
func applyLandlock(roDirs, rwDirs, execDirs, sockFiles []string, devDir string) error {
	abi, err := landlockABI()
	if err != nil {
		return err
	}
	if abi < 1 {
		return errLandlockUnavailable
	}
	handled := uint64(llFSExecute | llFSWriteFile | llFSReadFile | llFSReadDir |
		llFSRemoveDir | llFSRemoveFile | llFSMakeChar | llFSMakeDir | llFSMakeReg |
		llFSMakeSock | llFSMakeFifo | llFSMakeBlock | llFSMakeSym)
	if abi >= 2 {
		handled |= llFSRefer
	}
	if abi >= 3 {
		handled |= llFSTruncate
	}

	attr := landlockRulesetAttr{HandledAccessFS: handled}
	rfd, _, errno := syscall.Syscall(
		sysLandlockCreateRuleset,
		uintptr(unsafe.Pointer(&attr)),
		unsafe.Sizeof(attr),
		0,
	)
	if errno != 0 {
		return fmt.Errorf("landlock_create_ruleset: %w", errno)
	}
	rulesetFD := int(rfd)
	defer syscall.Close(rulesetFD)

	roAccess := uint64(llFSExecute | llFSReadFile | llFSReadDir)
	devAccess := uint64(llFSReadFile | llFSWriteFile | llFSReadDir)
	execAccess := uint64(llFSExecute)
	sockAccess := uint64(llFSExecute | llFSReadFile | llFSWriteFile)
	for _, dir := range roDirs {
		if dir == "" {
			continue
		}
		if err := addLandlockRule(rulesetFD, dir, roAccess, false); err != nil {
			return err
		}
	}
	for _, dir := range execDirs {
		if dir == "" {
			continue
		}
		if err := addLandlockRule(rulesetFD, dir, execAccess, false); err != nil {
			return err
		}
	}
	for _, f := range sockFiles {
		if f == "" {
			continue
		}
		if err := addLandlockRule(rulesetFD, f, sockAccess, true); err != nil {
			return err
		}
	}
	if err := addLandlockRule(rulesetFD, devDir, devAccess, true); err != nil {
		return err
	}
	for _, dir := range rwDirs {
		if err := addLandlockRule(rulesetFD, dir, handled, true); err != nil {
			return err
		}
	}
	if err := prctlNoNewPrivs(); err != nil {
		return err
	}
	if _, _, errno := syscall.Syscall(sysLandlockRestrictSelf, uintptr(rulesetFD), 0, 0); errno != 0 {
		return fmt.Errorf("landlock_restrict_self: %w", errno)
	}
	return nil
}
