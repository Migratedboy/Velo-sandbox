//go:build windows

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
	"strconv"
	"strings"
	"syscall"
	"time"

	"sandboxengine/internal/engine"
)

func windowsPathToWsl(p string) (string, error) {
	if strings.HasPrefix(p, "/") {
		return p, nil
	}
	abs, err := filepath.Abs(p)
	if err != nil {
		return "", err
	}
	if len(abs) >= 3 && abs[1] == ':' && (abs[2] == '\\' || abs[2] == '/') {
		drive := strings.ToLower(string(abs[0]))
		rest := strings.Trim(strings.ReplaceAll(abs[3:], "\\", "/"), "/")
		if rest == "" {
			return "/mnt/" + drive, nil
		}
		return "/mnt/" + drive + "/" + rest, nil
	}
	lower := strings.ToLower(abs)
	for _, prefix := range []string{`\\wsl.localhost\`, `\\wsl$\`} {
		if strings.HasPrefix(lower, prefix) {
			rest := abs[len(prefix):]
			if i := strings.IndexAny(rest, `\/`); i >= 0 {
				return "/" + strings.ReplaceAll(strings.TrimLeft(rest[i:], `\/`), "\\", "/"), nil
			}
		}
	}
	return "", fmt.Errorf("cannot map Windows path %q to a WSL path", p)
}

func resolveWSLBinary(input string) (string, error) {
	if input != "" {
		if strings.HasPrefix(input, "/") {
			return input, nil
		}
		return windowsPathToWsl(input)
	}
	if exe, err := os.Executable(); err == nil {
		dir := filepath.Dir(exe)
		for _, name := range []string{fmt.Sprintf("sandboxd-linux-%s", runtime.GOARCH), "sandboxd-linux"} {
			p := filepath.Join(dir, name)
			if info, err := os.Stat(p); err == nil && info.Mode().IsRegular() {
				return windowsPathToWsl(p)
			}
		}
	}
	return "sandboxd", nil
}

func resolveWSLNodeInput(input string) (string, error) {
	if input == "" {
		return "", nil
	}
	if strings.HasPrefix(input, "/") {
		return input, nil
	}
	return windowsPathToWsl(input)
}

// wslBootstrapScript runs inside WSL before the Linux daemon starts. It finds a
// real Linux Node.js binary (not Windows node.exe reached through /mnt), puts it
// first on PATH, and installs a pinned Node.js under the user's data directory
// when none exists. Args: $1 pidfile, $2 node hint (or empty), $3... daemon command.
const wslBootstrapScript = `set -e

echo $$ > "$1"
shift
node_hint="$1"
shift

is_linux_node() {
	[ -n "$1" ] || return 1
	[ -x "$1" ] || return 1
	case "$1" in
		/mnt/*) return 1 ;;
	esac
	real=$(readlink -f "$1" 2>/dev/null) || return 1
	[ -n "$real" ] || return 1
	case "$real" in
		/mnt/*) return 1 ;;
	esac
	magic=$(od -An -tx1 -N4 "$real" 2>/dev/null | tr -d ' \n')
	[ "$magic" = "7f454c46" ] || return 1
	"$1" -v >/dev/null 2>&1 || return 1
}

find_linux_node() {
	for p in \
		"$HOME/.local/node/bin/node" \
		"$HOME/.local/bin/node" \
		"$HOME/.volta/bin/node" \
		"$HOME/.fnm/aliases/default/bin/node" \
		"$HOME/.local/share/nvm/current/bin/node" \
		/usr/local/bin/node \
		/usr/bin/node \
		/snap/bin/node \
		"$HOME/.local/share/sandbox-engine/node/bin/node"; do
		if is_linux_node "$p"; then
			printf '%s\n' "$p"
			return 0
		fi
	done
	for p in \
		"$HOME"/.nvm/versions/node/*/bin/node \
		"$HOME"/.local/share/nvm/versions/node/*/bin/node \
		"$HOME"/.local/share/fnm/node-versions/*/installation/bin/node \
		"$HOME"/.fnm/node-versions/*/installation/bin/node \
		"$HOME"/.local/share/mise/installs/node/*/bin/node \
		"$HOME"/.asdf/installs/nodejs/*/bin/node \
		"$HOME"/.nodenv/versions/*/bin/node; do
		if is_linux_node "$p"; then
			printf '%s\n' "$p"
			return 0
		fi
	done
	old_ifs=$IFS
	IFS=:
	for d in $PATH; do
		case "$d" in
			""|/mnt/*) continue ;;
		esac
		if is_linux_node "$d/node"; then
			IFS=$old_ifs
			printf '%s\n' "$d/node"
			return 0
		fi
	done
	IFS=$old_ifs
	return 1
}

install_linux_node() {
	node_version=22.15.0
	node_machine=$(uname -m)
	case "$node_machine" in
		x86_64|amd64) node_arch=x64 ;;
		aarch64|arm64) node_arch=arm64 ;;
		*)
			echo "sandboxd: no Linux Node.js found and architecture $node_machine is not supported for auto-install; pass --wsl-node PATH" >&2
			return 1
			;;
	esac
	node_name="node-v${node_version}-linux-${node_arch}"
	share_dir="$HOME/.local/share/sandbox-engine"
	node_target="$share_dir/node"
	if is_linux_node "$node_target/bin/node"; then
		printf '%s\n' "$node_target/bin/node"
		return 0
	fi
	command -v tar >/dev/null 2>&1 || { echo "sandboxd: tar is missing in WSL; cannot install Linux Node.js" >&2; return 1; }
	command -v sha256sum >/dev/null 2>&1 || { echo "sandboxd: sha256sum is missing in WSL; cannot verify Linux Node.js" >&2; return 1; }
	downloader=""
	if command -v curl >/dev/null 2>&1; then
		downloader=curl
	elif command -v wget >/dev/null 2>&1; then
		downloader=wget
	else
		echo "sandboxd: curl and wget are missing in WSL; install Linux node or pass --wsl-node PATH" >&2
		return 1
	fi
	node_base="https://nodejs.org/dist/v${node_version}"
	mkdir -p "$share_dir" || return 1
	node_tmp=$(mktemp -d "$share_dir/.node-tmp.XXXXXX") || return 1
	download_status=0
	if [ "$downloader" = curl ]; then
		{ curl -fsSL "$node_base/$node_name.tar.xz" -o "$node_tmp/$node_name.tar.xz" && curl -fsSL "$node_base/SHASUMS256.txt" -o "$node_tmp/SHASUMS256.txt"; } || download_status=$?
	else
		{ wget -qO "$node_tmp/$node_name.tar.xz" "$node_base/$node_name.tar.xz" && wget -qO "$node_tmp/SHASUMS256.txt" "$node_base/SHASUMS256.txt"; } || download_status=$?
	fi
	if [ "$download_status" -ne 0 ]; then
		rm -rf "$node_tmp"
		echo "sandboxd: failed to download Linux Node.js from nodejs.org; install Linux node in WSL or pass --wsl-node PATH" >&2
		return 1
	fi
	if ! (cd "$node_tmp" && grep "  ${node_name}.tar.xz\$" SHASUMS256.txt | sha256sum -c - >/dev/null 2>&1); then
		rm -rf "$node_tmp"
		echo "sandboxd: Linux Node.js download checksum failed" >&2
		return 1
	fi
	if ! tar -xJf "$node_tmp/$node_name.tar.xz" -C "$node_tmp" >/dev/null 2>&1 || ! is_linux_node "$node_tmp/$node_name/bin/node"; then
		rm -rf "$node_tmp"
		echo "sandboxd: failed to extract Linux Node.js" >&2
		return 1
	fi
	rm -rf "$node_target"
	mv "$node_tmp/$node_name" "$node_target"
	rm -rf "$node_tmp"
	printf '%s\n' "$node_target/bin/node"
}

if [ -n "$node_hint" ]; then
	case "$node_hint" in
		/mnt/*)
			echo "sandboxd: --wsl-node must point to a Linux Node.js binary inside WSL, not a Windows path: $node_hint" >&2
			exit 1
			;;
	esac
	if ! is_linux_node "$node_hint"; then
		echo "sandboxd: --wsl-node is not an executable Linux Node.js binary: $node_hint" >&2
		exit 1
	fi
	node_bin="$node_hint"
else
	node_bin=$(find_linux_node || true)
	if [ -z "$node_bin" ]; then
		echo "sandboxd: no Linux Node.js found in WSL; installing Node.js 22.15.0 (one time)" >&2
		if node_bin=$(install_linux_node); then
			echo "sandboxd: using Linux Node.js at $node_bin" >&2
		else
			node_bin=""
			echo "sandboxd: warning: Node.js runtime is not available; Bash and Python still work" >&2
		fi
	fi
fi
if [ -n "$node_bin" ]; then
	node_dir=$(dirname "$node_bin")
	PATH="$node_dir:$PATH"
	export PATH
fi

exec "$@"
`

func setEnvValue(env []string, key, value string) []string {
	prefix := key + "="
	for i, kv := range env {
		if strings.HasPrefix(kv, prefix) {
			env[i] = prefix + value
			return env
		}
	}
	return append(env, prefix+value)
}

// appendWSLEnv adds names to WSLENV so wsl.exe forwards them from Windows.
func appendWSLEnv(env []string, names ...string) []string {
	var entries []string
	for _, kv := range env {
		if strings.HasPrefix(kv, "WSLENV=") {
			entries = strings.Split(strings.TrimPrefix(kv, "WSLENV="), ":")
			break
		}
	}
	have := make(map[string]bool)
	for _, ent := range entries {
		if ent != "" {
			have[strings.SplitN(ent, "/", 2)[0]] = true
		}
	}
	for _, name := range names {
		if !have[name] {
			entries = append(entries, name)
			have[name] = true
		}
	}
	var kept []string
	for _, ent := range entries {
		if ent != "" {
			kept = append(kept, ent)
		}
	}
	return setEnvValue(env, "WSLENV", strings.Join(kept, ":"))
}

func runServe(args []string) int {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	listen := fs.String("listen", platformDefaultEndpoint(), "IPC endpoint")
	stateDir := fs.String("state-dir", "", "state directory (Windows or WSL path)")
	token := fs.String("token", os.Getenv("SANDBOX_ENGINE_TOKEN"), "shared auth token")
	warmPoolSize := fs.Int("warm-pool-size", engine.WarmPoolDefaultSize, "paused runtime workers per sandbox key")
	maxProcesses := fs.Int("max-processes", engine.DefaultMaxProcesses, "process cap budget")
	allowDegraded := fs.Bool("allow-degraded-fs", false, "allow path-mask fallback without Landlock")
	secretsFile := fs.String("secrets-file", "", "JSON file of secret name/value pairs (Windows or WSL path)")
	auditLog := fs.String("audit-log", "", "append JSON audit lines to this file (Windows or WSL path)")
	idleTTL := fs.Int("idle-ttl", 1800, "idle session TTL in seconds (0 disables reaper)")
	distro := fs.String("wsl-distro", os.Getenv("SANDBOX_ENGINE_WSL_DISTRO"), "WSL distro (default: WSL default)")
	wslBinary := fs.String("wsl-binary", os.Getenv("SANDBOX_ENGINE_WSL_BINARY"), "Linux sandboxd path inside WSL or Windows path to it")
	wslNode := fs.String("wsl-node", os.Getenv("SANDBOX_ENGINE_WSL_NODE"), "Linux Node.js binary inside WSL or Windows path to it (default: auto-find, else install)")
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
	if !strings.HasPrefix(*listen, "tcp://") {
		fmt.Fprintln(os.Stderr, "sandboxd: on Windows, --listen must be a tcp:// endpoint such as tcp://127.0.0.1:7522")
		return 2
	}
	linuxBin, err := resolveWSLBinary(*wslBinary)
	if err != nil {
		fmt.Fprintln(os.Stderr, "sandboxd:", err)
		return 1
	}
	linuxNode, err := resolveWSLNodeInput(*wslNode)
	if err != nil {
		fmt.Fprintln(os.Stderr, "sandboxd:", err)
		return 1
	}
	var mappedState string
	if *stateDir != "" {
		mappedState, err = windowsPathToWsl(*stateDir)
		if err != nil {
			fmt.Fprintln(os.Stderr, "sandboxd:", err)
			return 1
		}
	}

	env := append([]string(nil), os.Environ()...)
	env = setEnvValue(env, "SANDBOX_ENGINE_TOKEN", *token)
	env = appendWSLEnv(env, "SANDBOX_ENGINE_TOKEN", "SANDBOX_DEBUG", "SANDBOX_ENGINE_CGROUP_ROOT", "SANDBOX_ENGINE_FORCE_DEGRADED_FS")

	distroArgs := []string{}
	if *distro != "" {
		distroArgs = append(distroArgs, "-d", *distro)
	}
	pidFile := fmt.Sprintf("/tmp/sandbox-engine-windows-%d.pid", os.Getpid())
	wslArgs := append([]string{}, distroArgs...)
	wslArgs = append(wslArgs, "-e", "sh", "-c", wslBootstrapScript, "sh", pidFile, linuxNode, linuxBin, "serve", "--listen", *listen)
	if mappedState != "" {
		wslArgs = append(wslArgs, "--state-dir", mappedState)
	}
	wslArgs = append(wslArgs, "--warm-pool-size", strconv.Itoa(*warmPoolSize), "--max-processes", strconv.Itoa(*maxProcesses))
	if *allowDegraded {
		wslArgs = append(wslArgs, "--allow-degraded-fs")
	}
	if *secretsFile != "" {
		mappedSecrets, err := windowsPathToWsl(*secretsFile)
		if err != nil {
			fmt.Fprintln(os.Stderr, "sandboxd:", err)
			return 1
		}
		wslArgs = append(wslArgs, "--secrets-file", mappedSecrets)
	}
	if *auditLog != "" {
		mappedAudit, err := windowsPathToWsl(*auditLog)
		if err != nil {
			fmt.Fprintln(os.Stderr, "sandboxd:", err)
			return 1
		}
		wslArgs = append(wslArgs, "--audit-log", mappedAudit)
	}
	wslArgs = append(wslArgs, "--idle-ttl", strconv.Itoa(*idleTTL))

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	cmd := exec.CommandContext(ctx, "wsl.exe", wslArgs...)
	cmd.Env = env
	cmd.Stdin = os.Stdin
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	err = cmd.Run()
	if ctx.Err() != nil {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		cleanupArgs := append([]string{}, distroArgs...)
		cleanupArgs = append(cleanupArgs, "-e", "sh", "-c", `test -s "$1" && kill "$(cat "$1")" 2>/dev/null; rm -f "$1"`, "sh", pidFile)
		_ = exec.CommandContext(cleanupCtx, "wsl.exe", cleanupArgs...).Run()
		return 0
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "sandboxd: WSL2 daemon failed:", err)
		return 1
	}
	return 0
}
