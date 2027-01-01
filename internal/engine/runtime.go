package engine

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"

	"sandboxengine/internal/protocol"
)

// Runtime is a resolved runtime executable and its stdin-program arguments.
type Runtime struct {
	Name      string
	Exe       string
	Real      string
	Args      []string
	Dir       string
	Prefix    string
	FileBased bool
}

// resolveRuntime maps friendly runtime names to a native executable on PATH.
func resolveRuntime(name string) (Runtime, error) {
	key := strings.ToLower(strings.TrimSpace(name))
	if key == "" {
		key = "node"
	}
	// File-based runtimes: compile/run from a temp source file in scratch.
	// They use /bin/sh as the executable and read the source from stdin.
	fileBased := map[string]struct {
		compiler string
		ext      string
		script   string
	}{
		"go":     {"go", "go", `f="$TMPDIR/main.go"; cat > "$f" || exit 1; d="$PWD/.sb-go"; mkdir -p "$d"; trap 'rm -rf "$d"' EXIT HUP INT TERM; HOME="$TMPDIR" GOTELEMETRY=off TMPDIR="$d" GOCACHE="$d" go run "$f"`},
		"golang": {"go", "go", `f="$TMPDIR/main.go"; cat > "$f" || exit 1; d="$PWD/.sb-go"; mkdir -p "$d"; trap 'rm -rf "$d"' EXIT HUP INT TERM; HOME="$TMPDIR" GOTELEMETRY=off TMPDIR="$d" GOCACHE="$d" go run "$f"`},
		"rust":   {"rustc", "rs", `f="$TMPDIR/main.rs"; cat > "$f" || exit 1; d="$PWD/.sb-rs"; mkdir -p "$d"; trap 'rm -rf "$d"' EXIT HUP INT TERM; rustc "$f" -o "$d/out" && "$d/out"`},
		"rustc":  {"rustc", "rs", `f="$TMPDIR/main.rs"; cat > "$f" || exit 1; d="$PWD/.sb-rs"; mkdir -p "$d"; trap 'rm -rf "$d"' EXIT HUP INT TERM; rustc "$f" -o "$d/out" && "$d/out"`},
		"rs":     {"rustc", "rs", `f="$TMPDIR/main.rs"; cat > "$f" || exit 1; d="$PWD/.sb-rs"; mkdir -p "$d"; trap 'rm -rf "$d"' EXIT HUP INT TERM; rustc "$f" -o "$d/out" && "$d/out"`},
		"java":   {"java", "java", `f="$TMPDIR/Main.java"; cat > "$f" || exit 1; java "$f"`},
	}
	if fb, ok := fileBased[key]; ok {
		compilerPath, err := exec.LookPath(fb.compiler)
		if err != nil {
			return Runtime{}, NewError(protocol.CodeUnsupported, "runtime %q: executable %q not found in PATH", name, fb.compiler)
		}
		cabs, err := filepath.Abs(compilerPath)
		if err != nil {
			return Runtime{}, NewError(protocol.CodeUnsupported, "runtime %q: %v", name, err)
		}
		creal, err := filepath.EvalSymlinks(cabs)
		if err != nil {
			creal = cabs
		}
		shellPath, err := exec.LookPath("sh")
		if err != nil {
			return Runtime{}, NewError(protocol.CodeUnsupported, "runtime %q: sh not found", name)
		}
		sabs, err := filepath.Abs(shellPath)
		if err != nil {
			return Runtime{}, NewError(protocol.CodeUnsupported, "runtime %q: %v", name, err)
		}
		sreal, err := filepath.EvalSymlinks(sabs)
		if err != nil {
			sreal = sabs
		}
		dir := filepath.Dir(creal)
		prefix := dir
		if filepath.Base(dir) == "bin" {
			prefix = filepath.Dir(dir)
		}
		canonical := fb.compiler
		if canonical == "rustc" {
			canonical = "rust"
		}
		return Runtime{Name: canonical, Exe: sreal, Real: sreal, Args: []string{"-c", fb.script}, Dir: dir, Prefix: prefix, FileBased: true}, nil
	}

	var alias, exe string
	var args []string
	switch key {
	case "node", "nodejs", "node20", "node22", "node24":
		alias, exe, args = "node", "node", []string{"-"}
	case "python", "python3", "python312", "python313", "python314":
		alias, exe, args = "python", "python3", []string{"-"}
	case "bash", "bash5", "bash52", "bash5.2":
		alias, exe, args = "bash", "bash", []string{"--noprofile", "--norc", "-s"}
	case "ruby", "ruby3":
		alias, exe, args = "ruby", "ruby", []string{"-"}
	case "php", "php8":
		alias, exe, args = "php", "php", []string{}
	default:
		return Runtime{}, NewError(protocol.CodeInvalid, "unsupported runtime %q (use node, python, bash, ruby, php, go, rust, or java)", name)
	}
	found, err := exec.LookPath(exe)
	if err != nil {
		// Some minimal images only expose "python".
		if exe == "python3" {
			if alt, altErr := exec.LookPath("python"); altErr == nil {
				found, err = alt, nil
			}
		}
		if err != nil {
			return Runtime{}, NewError(protocol.CodeUnsupported, "runtime %q: executable %q not found in PATH", name, exe)
		}
	}
	abs, err := filepath.Abs(found)
	if err != nil {
		return Runtime{}, NewError(protocol.CodeUnsupported, "runtime %q: %v", name, err)
	}
	real, err := filepath.EvalSymlinks(abs)
	if err != nil {
		real = abs
	}
	dir := filepath.Dir(real)
	prefix := dir
	if filepath.Base(dir) == "bin" {
		prefix = filepath.Dir(dir)
	}
	return Runtime{Name: alias, Exe: real, Real: real, Args: args, Dir: dir, Prefix: prefix}, nil
}

// builtinRuntimeNames is the stable order reported by PING.runtimes.
var builtinRuntimeNames = []string{"node", "python", "bash", "ruby", "php", "go", "rust", "java"}

// RuntimeAvailability resolves each built-in runtime and reports availability.
func RuntimeAvailability() []protocol.RuntimeInfo {
	out := make([]protocol.RuntimeInfo, 0, len(builtinRuntimeNames))
	for _, name := range builtinRuntimeNames {
		_, err := resolveRuntime(name)
		out = append(out, protocol.RuntimeInfo{Name: name, Available: err == nil})
	}
	return out
}

// mergeRuntimeEnv appends user-supplied env vars (KEY=VALUE) on top of the clean base env.
func mergeRuntimeEnv(base []string, extra map[string]string) []string {
	out := append([]string(nil), base...)
	if len(extra) == 0 {
		return out
	}
	// Remove any base entries that the extra map overrides.
	filtered := out[:0]
	for _, e := range out {
		keep := true
		for k := range extra {
			if strings.HasPrefix(e, k+"=") {
				keep = false
				break
			}
		}
		if keep {
			filtered = append(filtered, e)
		}
	}
	out = filtered
	for k, v := range extra {
		out = append(out, k+"="+v)
	}
	return out
}

// runtimeEnv builds a clean environment. Host secrets never enter the sandbox.
func runtimeEnv(rt Runtime, home, tmp string) []string {
	pathDirs := []string{rt.Dir}
	if runtime.GOOS == "darwin" {
		pathDirs = append(pathDirs, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin")
	} else {
		pathDirs = append(pathDirs, "/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin")
	}
	lang := "C.UTF-8"
	if runtime.GOOS == "darwin" {
		lang = "en_US.UTF-8"
	}
	return []string{
		"PATH=" + strings.Join(pathDirs, string(os.PathListSeparator)),
		"HOME=" + home,
		"TMPDIR=" + tmp,
		"TMP=" + tmp,
		"TEMP=" + tmp,
		"LANG=" + lang,
		"LC_ALL=" + lang,
		"TERM=dumb",
		"SANDBOXED=1",
	}
}
