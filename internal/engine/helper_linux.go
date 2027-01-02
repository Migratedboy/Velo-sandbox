//go:build linux

package engine

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"

	"sandboxengine/internal/protocol"
	"sandboxengine/internal/proxy"
)

type linuxChildConfig struct {
	Workspace       string            `json:"workspace"`
	Merged          string            `json:"merged"`
	Upper           string            `json:"upper"`
	Work            string            `json:"work"`
	Scratch         string            `json:"scratch"`
	CWD             string            `json:"cwd"`
	Exe             string            `json:"exe"`
	ExeName         string            `json:"exeName"`
	Args            []string          `json:"args"`
	Env             []string          `json:"env"`
	RuntimeRoot     string            `json:"runtimeRoot"`
	SensitivePaths  []string          `json:"sensitivePaths"`
	Volumes         []protocol.Volume `json:"volumes,omitempty"`
	NetworkAllow    []string          `json:"networkAllow,omitempty"`
	ProxySocket     string            `json:"proxySocket,omitempty"`
	MemoryMiB       int               `json:"memoryMiB"`
	CPUCores        float64           `json:"cpuCores"`
	TimeoutMs       int               `json:"timeoutMs"`
	NProcLimit      int               `json:"nprocLimit"`
	AllowDegradedFS bool              `json:"allowDegradedFS"`
	ForceDegradedFS bool              `json:"forceDegradedFS"`
}

// RunLinuxChild is the hidden helper entry point. The parent starts it with
// clone flags for user, mount, PID, net, IPC, and UTS namespaces. The helper
// builds the overlay, applies Landlock and seccomp, then forks the runtime as
// a child and waits for it.
func helperDebug(format string, args ...any) {
	if os.Getenv("SANDBOX_DEBUG") == "1" {
		fmt.Fprintf(os.Stderr, "sandbox debug: "+format+"\n", args...)
	}
}

func RunLinuxChild() int {
	helperDebug("helper start pid=%d uid=%d", os.Getpid(), os.Getuid())
	raw := os.Getenv("SANDBOX_CHILD_CONFIG")
	data, err := base64.RawURLEncoding.DecodeString(raw)
	if err != nil {
		childFail(fmt.Errorf("decode config: %w", err))
	}
	var cfg linuxChildConfig
	if err := json.Unmarshal(data, &cfg); err != nil {
		childFail(fmt.Errorf("parse config: %w", err))
	}
	if err := setupLinuxChild(&cfg); err != nil {
		childFail(err)
	}
	// Start the filtering-proxy bridge in this process (survives for the run).
	if len(cfg.NetworkAllow) > 0 {
		if err := startProxyBridge(); err != nil {
			childFail(fmt.Errorf("start proxy bridge: %w", err))
		}
	}
	// Fork the runtime as a child and wait.
	argv := append([]string{cfg.ExeName}, cfg.Args...)
	cmd := exec.Command(cfg.Exe, cfg.Args...)
	cmd.Args = argv
	cmd.Env = cfg.Env
	cmd.Stdin = os.Stdin
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		childFail(fmt.Errorf("start %s: %w", cfg.Exe, err))
	}
	return decodeExit(cmd.Wait())
}

func childFail(err error) {
	fmt.Fprintf(os.Stderr, "sandbox setup error: %v\n", err)
	os.Exit(126)
}

func setupLinuxChild(cfg *linuxChildConfig) error {
	if err := syscall.Mount("", "/", "", syscall.MS_REC|syscall.MS_PRIVATE, ""); err != nil {
		// Best-effort: some hosts (e.g. restricted CI runners) deny this even in
		// a user namespace. Continue; the new mount namespace still isolates us.
		fmt.Fprintf(os.Stderr, "warning: make mounts private: %v\n", err)
	}
	helperDebug("mounts private ok")

	overlayOpts := fmt.Sprintf(
		"lowerdir=%s,upperdir=%s,workdir=%s,userxattr",
		escapeOverlayOption(cfg.Workspace),
		escapeOverlayOption(cfg.Upper),
		escapeOverlayOption(cfg.Work),
	)
	if err := syscall.Mount("overlay", cfg.Merged, "overlay", syscall.MS_NOSUID|syscall.MS_NODEV, overlayOpts); err != nil {
		return fmt.Errorf("mount overlay: %w\nThis runner does not support overlay mounts in a user namespace. Use a self-hosted Linux runner with unprivileged user namespaces and overlayfs, or a privileged container.", err)
	}
	helperDebug("overlay ok")

	// Mount volumes into the overlay.
	for _, vol := range cfg.Volumes {
		hostPath := vol.HostPath
		sbPath := filepath.Join(cfg.Merged, filepath.FromSlash(vol.SandboxPath))
		if err := os.MkdirAll(filepath.Dir(sbPath), 0o755); err != nil {
			return fmt.Errorf("create volume parent: %w", err)
		}
		if err := os.MkdirAll(sbPath, 0o755); err != nil {
			return fmt.Errorf("create volume mountpoint: %w", err)
		}
		flags := uintptr(syscall.MS_BIND)
		if vol.ReadOnly {
			flags |= syscall.MS_RDONLY
		}
		if err := syscall.Mount(hostPath, sbPath, "", flags, ""); err != nil {
			return fmt.Errorf("mount volume %s: %w", hostPath, err)
		}
	}

	scratchOpts := fmt.Sprintf("size=%dm,mode=1777", LinuxDefaultScratchMiB)
	if err := syscall.Mount("tmpfs", cfg.Scratch, "tmpfs", syscall.MS_NOSUID|syscall.MS_NODEV|syscall.MS_NOEXEC, scratchOpts); err != nil {
		return fmt.Errorf("mount scratch tmpfs: %w", err)
	}
	helperDebug("scratch ok")

	if err := syscall.Mount("proc", "/proc", "proc", syscall.MS_NOSUID|syscall.MS_NODEV|syscall.MS_NOEXEC, ""); err != nil {
		return fmt.Errorf("mount /proc: %w", err)
	}
	helperDebug("proc ok")
	if err := syscall.Sethostname([]byte("sandbox")); err != nil {
		return fmt.Errorf("set hostname: %w", err)
	}
	helperDebug("hostname ok")

	// Give the sandbox a private /tmp so the proxy socket placeholder never
	// touches the host filesystem.
	if err := syscall.Mount("tmpfs", "/tmp", "tmpfs", syscall.MS_NOSUID|syscall.MS_NODEV|syscall.MS_NOEXEC, "size=1m,mode=1777"); err != nil {
		return fmt.Errorf("mount sandbox /tmp: %w", err)
	}
	allowNet := len(cfg.NetworkAllow) > 0
	if allowNet {
		if cfg.ProxySocket == "" {
			return errors.New("networkAllow requires a proxy socket")
		}
		// Bring up loopback so the in-sandbox proxy bridge can listen.
		// The helper has no PATH, so try the known locations.
		for _, ip := range []string{"/sbin/ip", "/bin/ip", "/usr/sbin/ip", "/usr/bin/ip"} {
			if _, err := os.Stat(ip); err == nil {
				_ = exec.Command(ip, "link", "set", "lo", "up").Run()
				break
			}
		}
		sbSock := proxy.SandboxSocketPath
		if err := os.WriteFile(sbSock, nil, 0o600); err != nil {
			return fmt.Errorf("create proxy socket placeholder: %w", err)
		}
		if err := syscall.Mount(cfg.ProxySocket, sbSock, "", syscall.MS_BIND, ""); err != nil {
			return fmt.Errorf("bind proxy socket: %w", err)
		}
	}

	// Filesystem allowlist: only runtime/system paths (read+exec), /dev, and
	// the overlay workspace + scratch tmpfs (read+write). $HOME, other .env
	// files, ~/.ssh, and ~/.aws are outside the allowlist.
	abi, err := landlockABI()
	if err != nil {
		return fmt.Errorf("landlock probe: %w", err)
	}
	if cfg.ForceDegradedFS {
		abi = 0
	}
	if abi >= 1 {
		roDirs := []string{"/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc", "/proc", "/sys", cfg.RuntimeRoot}
		execDirs := []string{filepath.Dir(proxy.SandboxSocketPath)}
		rwDirs := []string{cfg.Merged, cfg.Scratch}
		var sockFiles []string
		if allowNet {
			sockFiles = append(sockFiles, proxy.SandboxSocketPath)
		}
		for _, vol := range cfg.Volumes {
			sbPath := filepath.Join(cfg.Merged, filepath.FromSlash(vol.SandboxPath))
			if vol.ReadOnly {
				roDirs = append(roDirs, sbPath)
			} else {
				rwDirs = append(rwDirs, sbPath)
			}
		}
		if err := applyLandlock(roDirs, rwDirs, execDirs, sockFiles, "/dev"); err != nil {
			if !cfg.AllowDegradedFS {
				return fmt.Errorf("landlock: %w", err)
			}
			if maskErr := applyMaskMounts(cfg.SensitivePaths); maskErr != nil {
				return fmt.Errorf("path masks: %w", maskErr)
			}
		}
	} else {
		if !cfg.AllowDegradedFS {
			return errors.New("Landlock LSM is not available; set allowDegradedFS to use path masks only")
		}
		if err := applyMaskMounts(cfg.SensitivePaths); err != nil {
			return fmt.Errorf("path masks: %w", err)
		}
	}

	helperDebug("landlock stage done (abi=%d)", abi)
	if err := applyChildRlimits(cfg); err != nil {
		return err
	}
	helperDebug("rlimits ok")

	workDir := filepath.Join(cfg.Merged, filepath.FromSlash(cfg.CWD))
	info, err := os.Stat(workDir)
	if err != nil || !info.IsDir() {
		return fmt.Errorf("working directory %q is not available in the sandbox", cfg.CWD)
	}
	if err := os.Chdir(workDir); err != nil {
		return fmt.Errorf("chdir %s: %w", workDir, err)
	}

	helperDebug("cwd ok: %s", workDir)
	if err := installSeccomp(len(cfg.NetworkAllow) > 0); err != nil {
		return err
	}
	helperDebug("seccomp ok")
	return nil
}

// startProxyBridge listens on the loopback address inside the sandbox netns
// and forwards each TCP connection to the host proxy socket. Listen is
// synchronous so the runtime never races the listener.
func startProxyBridge() error {
	ln, err := net.Listen("tcp", proxy.BridgeAddr)
	if err != nil {
		return err
	}
	go func() {
		defer ln.Close()
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				up, err := net.Dial("unix", proxy.SandboxSocketPath)
				if err != nil {
					return
				}
				defer up.Close()
				go io.Copy(up, c)
				_, _ = io.Copy(c, up)
			}(conn)
		}
	}()
	return nil
}

func escapeOverlayOption(s string) string {
	var b strings.Builder
	for _, r := range s {
		if r == '\\' || r == ',' || r == ':' {
			b.WriteByte('\\')
		}
		b.WriteRune(r)
	}
	return b.String()
}

// applyMaskMounts is the degraded fallback for kernels without Landlock.
// It hides known credential paths, but it is weaker than Landlock.
func applyMaskMounts(paths []string) error {
	for _, p := range paths {
		info, err := os.Lstat(p)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return err
		}
		if info.IsDir() {
			if err := syscall.Mount("tmpfs", p, "tmpfs", syscall.MS_NOSUID|syscall.MS_NODEV|syscall.MS_NOEXEC, "size=1m,mode=000"); err != nil {
				return fmt.Errorf("mask %s: %w", p, err)
			}
			continue
		}
		if info.Mode().IsRegular() {
			if err := syscall.Mount("/dev/null", p, "", syscall.MS_BIND, ""); err != nil {
				return fmt.Errorf("mask %s: %w", p, err)
			}
		}
	}
	return nil
}

func setRLimit(resource int, cur, max uint64) error {
	if max != ^uint64(0) && cur > max {
		cur = max
	}
	return syscall.Setrlimit(resource, &syscall.Rlimit{Cur: cur, Max: max})
}

func applyChildRlimits(cfg *linuxChildConfig) error {
	if err := setRLimit(syscall.RLIMIT_CORE, 0, 0); err != nil {
		return fmt.Errorf("set RLIMIT_CORE: %w", err)
	}
	if err := setRLimit(syscall.RLIMIT_NOFILE, 256, 256); err != nil {
		return fmt.Errorf("set RLIMIT_NOFILE: %w", err)
	}
	const fsize = uint64(256 << 20)
	if err := setRLimit(syscall.RLIMIT_FSIZE, fsize, fsize); err != nil {
		return fmt.Errorf("set RLIMIT_FSIZE: %w", err)
	}
	cpuSoft := uint64((cfg.TimeoutMs+999)/1000) + 1
	if err := setRLimit(syscall.RLIMIT_CPU, cpuSoft, cpuSoft+1); err != nil {
		return fmt.Errorf("set RLIMIT_CPU: %w", err)
	}
	// RLIMIT_NPROC is 6 on Linux; Go's syscall package omits the constant.
	const rlimitNProc = 6
	var cur syscall.Rlimit
	if err := syscall.Getrlimit(rlimitNProc, &cur); err != nil {
		return fmt.Errorf("get RLIMIT_NPROC: %w", err)
	}
	nproc := uint64(cfg.NProcLimit)
	if cur.Max != ^uint64(0) && nproc > cur.Max {
		nproc = cur.Max
	}
	if err := setRLimit(rlimitNProc, nproc, nproc); err != nil {
		return fmt.Errorf("set RLIMIT_NPROC: %w", err)
	}
	return nil
}
