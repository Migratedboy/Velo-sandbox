// Command sandboxd is the local sub-millisecond sandbox daemon.
package main

import (
	"fmt"
	"io"
	"net"
	"os"
	"runtime"

	"sandboxengine/internal/engine"
	"sandboxengine/internal/protocol"
)

func main() {
	// Hidden re-exec entry point used inside new Linux namespaces.
	if len(os.Args) > 1 && os.Args[1] == "__sandbox-child" {
		os.Exit(engine.RunLinuxChild())
	}
	if len(os.Args) > 1 && os.Args[1] == "__sandbox-proxy-bridge" {
		// args: socketPath port
		if len(os.Args) < 4 {
			os.Exit(2)
		}
		os.Exit(runProxyBridge(os.Args[2], os.Args[3]))
	}
	if len(os.Args) < 2 {
		usage()
		os.Exit(2)
	}
	switch os.Args[1] {
	case "serve":
		os.Exit(runServe(os.Args[2:]))
	case "version":
		fmt.Printf("sandboxd %s (%s/%s, protocol %s)\n", protocol.Version, runtime.GOOS, runtime.GOARCH, protocol.Protocol)
	case "help", "-h", "--help":
		usage()
	default:
		fmt.Fprintf(os.Stderr, "sandboxd: unknown command %q\n", os.Args[1])
		usage()
		os.Exit(2)
	}
}

func usage() {
	fmt.Fprint(os.Stderr, `sandboxd - local ephemeral sandbox engine

Usage:
  sandboxd serve [flags]
  sandboxd version

Serve flags:
  --listen ENDPOINT          unix:///tmp/sandbox-engine.sock or tcp://127.0.0.1:7522
  --state-dir DIR            session/overlay state (Linux default: /dev/shm/sandbox-engine-<uid>; else user cache)
  --token SECRET             require a shared token (env SANDBOX_ENGINE_TOKEN)
  --warm-pool-size N         pre-started idle workers per sandbox/runtime/cwd/limits (default 1, 0 disables)
  --max-processes N          cgroup pids.max and RLIMIT_NPROC budget (1-4096, default 64)
  --allow-degraded-fs        permit path-mask fallback when Landlock is unavailable

Windows serve flags (sandboxd.exe launches the Linux daemon in WSL2):
  --wsl-distro NAME          WSL distro (default: WSL default, or SANDBOX_ENGINE_WSL_DISTRO)
  --wsl-binary PATH          Linux sandboxd inside WSL, or a Windows path to it
                             (default: sibling sandboxd-linux-<arch>, else sandboxd in WSL PATH, or SANDBOX_ENGINE_WSL_BINARY)
  --wsl-node PATH            Linux Node.js binary inside WSL for the Node runtime, or a Windows path to it
                             (default: auto-find a Linux node, else install Node.js 22.15.0 once; or SANDBOX_ENGINE_WSL_NODE)

Environment:
  SANDBOX_DEBUG=1            write helper/seccomp setup diagnostics to sandbox stderr
  SANDBOX_ENGINE_CGROUP_ROOT delegated cgroup v2 directory to use as the parent
  SANDBOX_ENGINE_TOKEN       default --token value
  SANDBOX_ENGINE_FORCE_DEGRADED_FS=1
                             test only: treat Landlock as unavailable (needs --allow-degraded-fs)

Linux/WSL2 cgroup v2: on systemd hosts, serve re-execs once in a user systemd scope
and delegates a cgroup under app.slice, so memory, CPU, and process caps are enforced.
Windows: sandboxd.exe serve launches the Linux daemon inside WSL2 and exposes it on
tcp://127.0.0.1:7522 through WSL2 localhost forwarding.
`)
}

func runProxyBridge(socketPath, port string) int {
	ln, err := net.Listen("tcp", "127.0.0.1:"+port)
	if err != nil {
		return 1
	}
	defer ln.Close()
	for {
		conn, err := ln.Accept()
		if err != nil {
			continue
		}
		go func(c net.Conn) {
			defer c.Close()
			up, err := net.Dial("unix", socketPath)
			if err != nil {
				return
			}
			defer up.Close()
			go io.Copy(up, c)
			io.Copy(c, up)
		}(conn)
	}
}

func platformDefaultEndpoint() string {
	if env := os.Getenv("SANDBOX_ENGINE_ENDPOINT"); env != "" {
		return env
	}
	if runtime.GOOS == "windows" {
		return "tcp://127.0.0.1:7522"
	}
	return "unix:///tmp/sandbox-engine.sock"
}
