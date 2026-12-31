//go:build !windows

package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"

	"sandboxengine/internal/daemon"
	"sandboxengine/internal/proxy"
	"sandboxengine/internal/engine"
	"sandboxengine/internal/protocol"
)

// maybeReexecDelegatedCgroup moves the Linux daemon into a user systemd scope
// when the current cgroup is not delegated. Without a writable source cgroup,
// the kernel denies both cgroup.procs migration and CLONE_INTO_CGROUP.
func maybeReexecDelegatedCgroup() {
	if runtime.GOOS != "linux" || os.Getenv("SANDBOX_ENGINE_CGROUP_REEXEC") == "1" || os.Getenv("SANDBOX_ENGINE_CGROUP_ROOT") != "" {
		return
	}
	if data, err := os.ReadFile("/proc/self/cgroup"); err == nil && strings.Contains(string(data), "/user.slice/") {
		return
	}
	if _, err := os.Stat("/sys/fs/cgroup/cgroup.controllers"); err != nil {
		return
	}
	uid := os.Getuid()
	if _, err := os.Stat(fmt.Sprintf("/sys/fs/cgroup/user.slice/user-%d.slice", uid)); err != nil {
		return
	}
	runtimeDir := os.Getenv("XDG_RUNTIME_DIR")
	if runtimeDir == "" {
		runtimeDir = fmt.Sprintf("/run/user/%d", uid)
	}
	if _, err := os.Stat(filepath.Join(runtimeDir, "systemd", "private")); err != nil {
		return
	}
	systemdRun, err := exec.LookPath("systemd-run")
	if err != nil {
		return
	}
	exe, err := os.Executable()
	if err != nil {
		return
	}
	env := append(os.Environ(), "SANDBOX_ENGINE_CGROUP_REEXEC=1")
	if os.Getenv("XDG_RUNTIME_DIR") == "" {
		env = append(env, "XDG_RUNTIME_DIR="+runtimeDir)
	}
	if os.Getenv("DBUS_SESSION_BUS_ADDRESS") == "" {
		bus := filepath.Join(runtimeDir, "bus")
		if _, err := os.Stat(bus); err == nil {
			env = append(env, "DBUS_SESSION_BUS_ADDRESS=unix:path="+bus)
		}
	}
	args := append([]string{"systemd-run", "--user", "--scope", "--quiet", "-p", "Delegate=yes", "--", exe}, os.Args[1:]...)
	if err := syscall.Exec(systemdRun, args, env); err != nil {
		fmt.Fprintln(os.Stderr, "sandboxd: systemd scope re-exec failed, continuing without delegation:", err)
	}
}

func runServe(args []string) int {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	listen := fs.String("listen", platformDefaultEndpoint(), "IPC endpoint")
	stateDir := fs.String("state-dir", "", "state directory")
	token := fs.String("token", os.Getenv("SANDBOX_ENGINE_TOKEN"), "shared auth token")
	warmPoolSize := fs.Int("warm-pool-size", engine.WarmPoolDefaultSize, "paused runtime workers per sandbox key")
	maxProcesses := fs.Int("max-processes", engine.DefaultMaxProcesses, "process cap budget")
	allowDegraded := fs.Bool("allow-degraded-fs", false, "allow path-mask fallback without Landlock")
	secretsFile := fs.String("secrets-file", "", "JSON file of secret name/value pairs")
	auditLog := fs.String("audit-log", "", "append JSON audit lines to this file")
	idleTTL := fs.Int("idle-ttl", 1800, "idle session TTL in seconds (0 disables reaper)")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if *warmPoolSize < 0 {
		fmt.Fprintln(os.Stderr, "sandboxd: --warm-pool-size must be >= 0")
		return 2
	}
	if *maxProcesses < 1 || *maxProcesses > engine.MaxProcessesLimit {
		fmt.Fprintf(os.Stderr, "sandboxd: --max-processes must be between 1 and %d\n", engine.MaxProcessesLimit)
		return 2
	}
	maybeReexecDelegatedCgroup()

	eng, err := engine.New(engine.Options{
		StateDir:        *stateDir,
		AllowDegradedFS: *allowDegraded,
		WarmPoolSize:    *warmPoolSize,
		DisableWarmPool: *warmPoolSize == 0,
		MaxProcesses:    *maxProcesses,
		SecretsFile:     *secretsFile,
		IdleTTL:         time.Duration(*idleTTL) * time.Second,
	})
	if err != nil {
		fmt.Fprintln(os.Stderr, "sandboxd:", err)
		return 1
	}
	defer func() { _ = eng.Close() }()

	ln, cleanup, err := daemon.Listen(*listen)
	if err != nil {
		fmt.Fprintln(os.Stderr, "sandboxd: listen:", err)
		return 1
	}
	defer cleanup()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	fmt.Fprintf(os.Stderr, "sandboxd %s listening on %s (%s/%s)\n", protocol.Version, *listen, runtime.GOOS, runtime.GOARCH)
	srv := &daemon.Server{Engine: eng, Token: *token, Version: protocol.Version, AuditLog: *auditLog}
	// Start filtering HTTP CONNECT proxy on a Unix socket.
	proxySock := "/tmp/sandbox-proxy.sock"
	go func() { _ = proxy.Serve(proxySock) }()
	if err := srv.Serve(ctx, ln); err != nil {
		fmt.Fprintln(os.Stderr, "sandboxd:", err)
		return 1
	}
	return 0
}
