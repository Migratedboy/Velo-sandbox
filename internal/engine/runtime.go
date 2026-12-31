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
	Name   string
	Exe    string
	Real   string
	Args   []string
	Dir    string
	Prefix string
}

// resolveRuntime maps friendly runtime names to a native executable on PATH.
func resolveRuntime(name string) (Runtime, error) {
	key := strings.ToLower(strings.TrimSpace(name))
	if key == "" {
		key = "node"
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
		return Runtime{}, NewError(protocol.CodeInvalid, "unsupported runtime %q (use node, python, bash, ruby, or php)", name)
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

// mergeRuntimeEnv appends user-supplied env vars (KEY=VALUE) on top of the clean base env.
func mergeRuntimeEnv(base []string, extra map[string]string) []string {
	out := append([]string(nil), base...)
	if len(extra) == 0 {
		return out
	}
	// Remove any base entries that the user overrides.
	overridden := make(map[string]bool, len(extra))
	for k := range extra {
		overridden[k+"="] = true
	}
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
