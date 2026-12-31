package daemon

import (
	"net"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestListenTCPLoopbackOnly(t *testing.T) {
	ln, cleanup, err := Listen("tcp://127.0.0.1:0")
	if err != nil {
		t.Fatalf("Listen tcp loopback: %v", err)
	}
	defer cleanup()
	conn, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatalf("dial listener: %v", err)
	}
	_ = conn.Close()

	if _, _, err := Listen("tcp://0.0.0.0:0"); err == nil {
		t.Error("expected non-loopback TCP bind to be rejected")
	}
	if _, _, err := Listen("tcp://192.0.2.1:0"); err == nil {
		t.Error("expected non-loopback TCP bind to be rejected")
	}
	if _, _, err := Listen(""); err == nil {
		t.Error("expected empty endpoint to be rejected")
	}
}

func TestListenUnix(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix socket semantics differ on Windows")
	}
	dir := t.TempDir()
	sock := filepath.Join(dir, "sandbox.sock")

	ln, cleanup, err := Listen("unix://" + sock)
	if err != nil {
		t.Fatalf("Listen unix: %v", err)
	}
	info, err := os.Lstat(sock)
	if err != nil {
		t.Fatalf("stat socket: %v", err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Errorf("socket mode = %o, want 600", info.Mode().Perm())
	}
	if _, _, err := Listen("unix://" + sock); err == nil {
		t.Error("expected second Listen on active socket to fail")
	}
	cleanup()
	if _, err := os.Lstat(sock); !os.IsNotExist(err) {
		t.Errorf("socket should be removed by cleanup, stat err = %v", err)
	}

	// A stale socket left by a crashed daemon is replaced.
	stale, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatalf("create stale socket: %v", err)
	}
	_ = stale.Close() // closes fd; on Linux the path remains
	_ = ln
	ln2, cleanup2, err := Listen("unix://" + sock)
	if err != nil {
		t.Fatalf("Listen over stale socket: %v", err)
	}
	cleanup2()
	_ = ln2

	// Regular files at the socket path must never be removed.
	file := filepath.Join(dir, "not-a-socket")
	if err := os.WriteFile(file, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := Listen("unix://" + file); err == nil {
		t.Error("expected refusal to replace a regular file")
	}
	if data, err := os.ReadFile(file); err != nil || string(data) != "keep" {
		t.Errorf("regular file was modified or removed: %q, %v", data, err)
	}
}
