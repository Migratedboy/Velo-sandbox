//go:build linux

package engine

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCgroupWritesLimitsAndBurst(t *testing.T) {
	if !cgroupV2Mounted() {
		t.Skip("cgroup v2 is not mounted")
	}
	root := t.TempDir()
	// Simulate a delegated parent cgroup on a normal filesystem.
	if err := os.WriteFile(filepath.Join(root, "cgroup.controllers"), []byte("cpu memory pids"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "cgroup.subtree_control"), []byte("cpu memory pids"), 0o644); err != nil {
		t.Fatal(err)
	}
	cg := newCgroup(root, "test-1", 512, 1.0, 64)
	if !cg.active() {
		t.Fatalf("cgroup not active: %s", cg.warning())
	}
	if cg.warning() != "" {
		t.Errorf("unexpected warning: %s", cg.warning())
	}
	path := filepath.Join(root, "sandbox-engine-test-1")

	read := func(name string) string {
		t.Helper()
		data, err := os.ReadFile(filepath.Join(path, name))
		if err != nil {
			t.Fatalf("read %s: %v", name, err)
		}
		return strings.TrimSpace(string(data))
	}
	if got := read("memory.max"); got != "536870912" {
		t.Errorf("memory.max = %q, want 536870912 (512 MiB)", got)
	}
	if got := read("pids.max"); got != "64" {
		t.Errorf("pids.max = %q, want 64", got)
	}
	if got := read("cpu.max"); got != "100000 100000" {
		t.Errorf("cpu.max = %q, want 100000 100000 (1.0 core)", got)
	}
	if got := read("cpu.max.burst"); got != "50000" {
		t.Errorf("cpu.max.burst = %q, want 50000", got)
	}
	if got := read("memory.swap.max"); got != "0" {
		t.Errorf("memory.swap.max = %q, want 0", got)
	}
	if got := read("memory.oom.group"); got != "1" {
		t.Errorf("memory.oom.group = %q, want 1", got)
	}

	if err := cg.add(4242); err != nil {
		t.Fatalf("add pid: %v", err)
	}
	if got := read("cgroup.procs"); got != "4242" {
		t.Errorf("cgroup.procs = %q, want 4242", got)
	}
	cg.kill()
	if got := read("cgroup.kill"); got != "1" {
		t.Errorf("cgroup.kill = %q, want 1", got)
	}
	// A real cgroupfs lets rmdir remove the control files with the directory.
	// Clear the fake files first so os.Remove behaves the same on a normal filesystem.
	entries, err := os.ReadDir(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if err := os.Remove(filepath.Join(path, entry.Name())); err != nil {
			t.Fatal(err)
		}
	}
	cg.remove()
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Errorf("cgroup directory should be removed, stat err = %v", err)
	}
	if cg.active() {
		t.Error("cgroup should be inactive after remove")
	}
}
