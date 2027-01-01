//go:build linux

package engine

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// cgroup wraps one cgroup v2 leaf. When the daemon is not delegated a writable
// cgroup subtree, path stays empty and the engine relies on rlimits and timeouts.
type cgroup struct {
	path     string
	warnings []string
}

var cgroupControllers = []string{"cpu", "memory", "pids"}

func cgroupV2Mounted() bool {
	_, err := os.Stat("/sys/fs/cgroup/cgroup.controllers")
	return err == nil
}

func currentCgroupDir() string {
	if root := os.Getenv("SANDBOX_ENGINE_CGROUP_ROOT"); root != "" {
		return root
	}
	data, err := os.ReadFile("/proc/self/cgroup")
	if err != nil {
		return ""
	}
	for _, line := range strings.Split(string(data), "\n") {
		parts := strings.SplitN(line, ":", 3)
		if len(parts) == 3 && parts[0] == "0" {
			rel := strings.TrimPrefix(parts[2], "/")
			return filepath.Join("/sys/fs/cgroup", rel)
		}
	}
	return ""
}

func readTrimmed(path string) string {
	data, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(data))
}

func cgroupHasControllers(dir string, wanted []string) bool {
	available := make(map[string]bool)
	for _, c := range strings.Fields(readTrimmed(filepath.Join(dir, "cgroup.controllers"))) {
		available[c] = true
	}
	for _, c := range wanted {
		if !available[c] {
			return false
		}
	}
	return true
}

func enableControllers(dir string, wanted []string) error {
	if !cgroupHasControllers(dir, wanted) {
		return fmt.Errorf("%s does not offer all required controllers", dir)
	}
	enabled := make(map[string]bool)
	for _, c := range strings.Fields(readTrimmed(filepath.Join(dir, "cgroup.subtree_control"))) {
		enabled[c] = true
	}
	var add []string
	for _, c := range wanted {
		if !enabled[c] {
			add = append(add, "+"+c)
		}
	}
	if len(add) == 0 {
		return nil
	}
	return os.WriteFile(filepath.Join(dir, "cgroup.subtree_control"), []byte(strings.Join(add, " ")), 0o644)
}

// autoDelegateCgroup creates an empty delegated cgroup root under the user's
// systemd app.slice. This works without root on systemd machines (including
// WSL2), where the login shell runs in an undelegated cgroup.
func autoDelegateCgroup() string {
	return autoDelegateCgroupIn("/sys/fs/cgroup", os.Getuid())
}

func autoDelegateCgroupIn(base string, uid int) string {
	userSlice := filepath.Join(base, "user.slice", fmt.Sprintf("user-%d.slice", uid))
	var candidates []string
	if entries, err := os.ReadDir(userSlice); err == nil {
		for _, ent := range entries {
			if ent.IsDir() && strings.HasSuffix(ent.Name(), ".service") {
				candidates = append(candidates, filepath.Join(userSlice, ent.Name(), "app.slice"))
			}
		}
	}
	candidates = append(candidates, filepath.Join(userSlice, fmt.Sprintf("user@%d.service", uid), "app.slice"))
	seen := make(map[string]bool)
	for _, appSlice := range candidates {
		if seen[appSlice] {
			continue
		}
		seen[appSlice] = true
		if !cgroupHasControllers(appSlice, cgroupControllers) {
			continue
		}
		if err := enableControllers(appSlice, cgroupControllers); err != nil {
			continue
		}
		root := filepath.Join(appSlice, fmt.Sprintf("sandbox-engine-%d", uid))
		if err := os.Mkdir(root, 0o755); err != nil && !os.IsExist(err) {
			continue
		}
		info, err := os.Stat(root)
		if err != nil || !info.IsDir() {
			continue
		}
		if err := enableControllers(root, cgroupControllers); err != nil {
			continue
		}
		cleanupCgroupChildren(root)
		return root
	}
	return ""
}

func cleanupCgroupChildren(root string) {
	entries, err := os.ReadDir(root)
	if err != nil {
		return
	}
	for _, ent := range entries {
		if !ent.IsDir() || !strings.HasPrefix(ent.Name(), "sandbox-engine-") {
			continue
		}
		path := filepath.Join(root, ent.Name())
		_ = os.WriteFile(filepath.Join(path, "cgroup.kill"), []byte("1"), 0o644)
		_ = os.Remove(path)
	}
}

func resolveCgroupRoot() string {
	if root := os.Getenv("SANDBOX_ENGINE_CGROUP_ROOT"); root != "" {
		return root
	}
	if !cgroupV2Mounted() {
		return ""
	}
	if root := autoDelegateCgroup(); root != "" {
		return root
	}
	return currentCgroupDir()
}

func newCgroup(parent, id string, memoryMiB int, cpuCores float64, pidsMax int) *cgroup {
	cg := &cgroup{}
	if !cgroupV2Mounted() {
		cg.warnings = append(cg.warnings, "cgroup v2 not mounted: memory/CPU/process caps fall back to rlimits and timeout")
		return cg
	}
	if parent == "" {
		cg.warnings = append(cg.warnings, "cgroup v2 parent not found: memory/CPU/process caps fall back to rlimits and timeout")
		return cg
	}
	if err := enableControllers(parent, cgroupControllers); err != nil {
		cg.warnings = append(cg.warnings, fmt.Sprintf("cgroup v2 unavailable (%v): memory/CPU/process caps fall back to rlimits and timeout", err))
		return cg
	}
	path := filepath.Join(parent, "sandbox-engine-"+id)
	if err := os.Mkdir(path, 0o755); err != nil {
		// A stale directory from a crashed previous run can block creation.
		// Remove it and retry once before falling back to rlimits.
		if os.IsExist(err) {
			_ = os.Remove(path)
			if err2 := os.Mkdir(path, 0o755); err2 != nil {
				cg.warnings = append(cg.warnings, fmt.Sprintf("cgroup v2 unavailable (%v): memory/CPU/process caps fall back to rlimits and timeout", err2))
				return cg
			}
		} else {
			cg.warnings = append(cg.warnings, fmt.Sprintf("cgroup v2 unavailable (%v): memory/CPU/process caps fall back to rlimits and timeout", err))
			return cg
		}
	}
	cg.path = path

	quota := int(cpuCores * 100000)
	if quota < 1000 {
		quota = 1000
	}
	required := map[string]string{
		"memory.max": strconv.FormatInt(int64(memoryMiB)<<20, 10),
		"pids.max":   strconv.Itoa(pidsMax),
		"cpu.max":    fmt.Sprintf("%d 100000", quota),
	}
	for name, value := range required {
		if err := os.WriteFile(filepath.Join(path, name), []byte(value), 0o644); err != nil {
			cg.warnings = append(cg.warnings, fmt.Sprintf("cgroup v2 setting %s unavailable (%v): caps fall back to rlimits and timeout", name, err))
			cg.remove()
			return cg
		}
	}
	// Optional hardening and burst allowance.
	_ = os.WriteFile(filepath.Join(path, "memory.swap.max"), []byte("0"), 0o644)
	_ = os.WriteFile(filepath.Join(path, "memory.oom.group"), []byte("1"), 0o644)
	_ = os.WriteFile(filepath.Join(path, "cpu.max.burst"), []byte(strconv.Itoa(quota/2)), 0o644)
	return cg
}

func (c *cgroup) active() bool { return c != nil && c.path != "" }

func (c *cgroup) warning() string {
	if c == nil || len(c.warnings) == 0 {
		return ""
	}
	return c.warnings[0]
}

func (c *cgroup) add(pid int) error {
	if !c.active() {
		return nil
	}
	return os.WriteFile(filepath.Join(c.path, "cgroup.procs"), []byte(strconv.Itoa(pid)), 0o644)
}

func (c *cgroup) kill() {
	if !c.active() {
		return
	}
	_ = os.WriteFile(filepath.Join(c.path, "cgroup.kill"), []byte("1"), 0o644)
}

func (c *cgroup) remove() {
	if c == nil || c.path == "" {
		return
	}
	_ = os.Remove(c.path)
	c.path = ""
}
