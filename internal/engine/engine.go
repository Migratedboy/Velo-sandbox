// Package engine implements isolated, copy-on-write command execution for Linux and macOS.
package engine

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"

	"sandboxengine/internal/protocol"
)

const (
	DefaultTimeoutMs       = 5000
	DefaultMemoryMiB       = 512
	DefaultCPUCores        = 1.0
	DefaultMaxProcesses    = 64
	MaxProcessesLimit      = 4096
	DefaultWarmDelay       = 120 * time.Millisecond
	MinTimeoutMs           = 10
	MaxTimeoutMs           = 120000
	MinMemoryMiB           = 32
	MaxMemoryMiB           = 8192
	MinCPUCores            = 0.10
	MaxCPUCores            = 8.0
	MaxCodeBytes           = 1 << 20
	MaxOutputBytes         = 1 << 20
	MaxDiffContentBytes    = 256 << 10
	MaxDiffTotalBytes      = 4 << 20
	WarmPoolDefaultSize    = 1
	HostCPUBurstFraction   = 0.5 // cpu.max.burst gets half of one period at the quota rate
	LinuxDefaultScratchMiB = 64
)

// Options configures a platform engine.
type Options struct {
	StateDir        string
	AllowDegradedFS bool
	WarmPoolSize    int
	DisableWarmPool bool
	MaxProcesses    int
	WarmDelay       time.Duration
	SecretsProvider SecretsProvider
	SecretsFile     string
	IdleTTL         time.Duration
	AuditLog        string
}

func (o Options) withDefaults() Options {
	if strings.TrimSpace(o.StateDir) == "" {
		o.StateDir = defaultStateDir()
	}
	if o.WarmPoolSize <= 0 {
		o.WarmPoolSize = WarmPoolDefaultSize
	}
	if o.DisableWarmPool {
		o.WarmPoolSize = 0
	}
	if o.MaxProcesses <= 0 {
		o.MaxProcesses = DefaultMaxProcesses
	}
	if o.WarmDelay <= 0 {
		o.WarmDelay = DefaultWarmDelay
	}
	if o.IdleTTL < 0 {
		o.IdleTTL = 30 * time.Minute
	}
	return o
}

// New builds the engine for the current platform.
func New(opts Options) (Engine, error) {
	if opts.MaxProcesses > MaxProcessesLimit {
		return nil, NewError(protocol.CodeSetup, "maxProcesses must not exceed %d", MaxProcessesLimit)
	}
	return newPlatformEngine(opts)
}

// Engine is the platform-independent sandbox driver.
type Engine interface {
	Run(ctx context.Context, payload protocol.RunPayload) (protocol.RunResult, error)
	RunStream(ctx context.Context, payload protocol.RunPayload, onChunk func(stream, data string)) (protocol.RunResult, error)
	Diff(ctx context.Context, sandboxID string) (protocol.DiffResult, error)
	Commit(ctx context.Context, sandboxID string) (protocol.DiffResult, error)
	Kill(ctx context.Context, sandboxID string) error
	Close() error
}

// hostEntry records a host file's state for conflict detection.
type hostEntry struct {
	Size  int64
	Mtime int64
}

// Error is an engine error with a stable wire code.
type Error struct {
	Code    string
	Message string
}

func (e *Error) Error() string { return e.Code + ": " + e.Message }

// NewError builds a coded engine error.
func NewError(code, format string, args ...any) *Error {
	return &Error{Code: code, Message: fmt.Sprintf(format, args...)}
}

// AsError converts any error into a coded engine error.
func AsError(err error) *Error {
	if err == nil {
		return nil
	}
	var e *Error
	if errors.As(err, &e) {
		return e
	}
	return &Error{Code: protocol.CodeInternal, Message: err.Error()}
}

func applyRunDefaults(p *protocol.RunPayload) error {
	if p.Code == "" {
		return NewError(protocol.CodeInvalid, "code is required")
	}
	if len(p.Code) > MaxCodeBytes {
		return NewError(protocol.CodeInvalid, "code is %d bytes; limit is %d", len(p.Code), MaxCodeBytes)
	}
	if strings.TrimSpace(p.Runtime) == "" {
		p.Runtime = "node"
	}
	if p.TimeoutMs == 0 {
		p.TimeoutMs = DefaultTimeoutMs
	}
	if p.TimeoutMs < MinTimeoutMs || p.TimeoutMs > MaxTimeoutMs {
		return NewError(protocol.CodeInvalid, "timeoutMs must be between %d and %d", MinTimeoutMs, MaxTimeoutMs)
	}
	if p.MaxMemoryMiB == 0 {
		p.MaxMemoryMiB = DefaultMemoryMiB
	}
	if p.MaxMemoryMiB < MinMemoryMiB || p.MaxMemoryMiB > MaxMemoryMiB {
		return NewError(protocol.CodeInvalid, "maxMemoryMiB must be between %d and %d", MinMemoryMiB, MaxMemoryMiB)
	}
	if p.MaxCPUCores == 0 {
		p.MaxCPUCores = DefaultCPUCores
	}
	if p.MaxCPUCores < MinCPUCores || p.MaxCPUCores > MaxCPUCores {
		return NewError(protocol.CodeInvalid, "maxCpuCores must be between %.2f and %.2f", MinCPUCores, MaxCPUCores)
	}
	cwd, err := cleanCWD(p.CWD)
	if err != nil {
		return err
	}
	p.CWD = cwd
	if err := validateEnv(p.Env); err != nil {
		return err
	}
	if err := validateVolumes(p.Volumes); err != nil {
		return err
	}
	if err := validateSecrets(p.Secrets); err != nil {
		return err
	}
	return nil
}

func validateVolumes(vols []protocol.Volume) error {
	for _, v := range vols {
		if strings.TrimSpace(v.HostPath) == "" {
			return NewError(protocol.CodeInvalid, "volume hostPath is required")
		}
		if strings.TrimSpace(v.SandboxPath) == "" {
			return NewError(protocol.CodeInvalid, "volume sandboxPath is required")
		}
		if filepath.IsAbs(v.SandboxPath) {
			return NewError(protocol.CodeInvalid, "volume sandboxPath must be relative")
		}
		clean := filepath.Clean(v.SandboxPath)
		if clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) {
			return NewError(protocol.CodeInvalid, "volume sandboxPath must not escape the workspace")
		}
	}
	return nil
}

func validateSecrets(names []string) error {
	if len(names) > 32 {
		return NewError(protocol.CodeInvalid, "secrets may contain at most 32 names")
	}
	for _, n := range names {
		if !validEnvName(n) {
			return NewError(protocol.CodeInvalid, "invalid secret name %q", n)
		}
	}
	return nil
}

// validateEnv checks that env keys are valid POSIX variable names and values fit.
func validateEnv(env map[string]string) error {
	if len(env) == 0 {
		return nil
	}
	if len(env) > 64 {
		return NewError(protocol.CodeInvalid, "env may contain at most 64 variables")
	}
	for k, v := range env {
		if !validEnvName(k) {
			return NewError(protocol.CodeInvalid, "invalid env variable name %q", k)
		}
		if len(v) > 32768 {
			return NewError(protocol.CodeInvalid, "env value for %q exceeds 32768 bytes", k)
		}
	}
	return nil
}

func validEnvName(name string) bool {
	if name == "" || len(name) > 256 {
		return false
	}
	for i, r := range name {
		if r == '_' || (r >= 'A' && r <= 'Z') || (r >= 'a' && r <= 'z') {
			continue
		}
		if i > 0 && r >= '0' && r <= '9' {
			continue
		}
		return false
	}
	return true
}

func cleanCWD(cwd string) (string, error) {
	cwd = strings.TrimSpace(cwd)
	if cwd == "" || cwd == "." {
		return ".", nil
	}
	if filepath.IsAbs(cwd) {
		return "", NewError(protocol.CodeInvalid, "cwd must be relative to the workspace")
	}
	clean := filepath.Clean(cwd)
	if clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) {
		return "", NewError(protocol.CodeInvalid, "cwd must not escape the workspace")
	}
	return clean, nil
}

// validateWorkspace resolves a workspace path and rejects unsafe layouts.
func validateWorkspace(workspace, stateDir string) (string, error) {
	if strings.TrimSpace(workspace) == "" {
		return "", NewError(protocol.CodeInvalid, "workspace is required for the first run")
	}
	abs, err := filepath.Abs(workspace)
	if err != nil {
		return "", NewError(protocol.CodeInvalid, "workspace: %v", err)
	}
	real, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return "", NewError(protocol.CodeInvalid, "workspace %q: %v", abs, err)
	}
	info, err := os.Stat(real)
	if err != nil || !info.IsDir() {
		return "", NewError(protocol.CodeInvalid, "workspace %q is not a directory", real)
	}
	if filepath.Dir(real) == real {
		return "", NewError(protocol.CodeInvalid, "workspace must not be a filesystem root")
	}
	sdAbs, err := filepath.Abs(stateDir)
	if err != nil {
		return "", NewError(protocol.CodeInvalid, "state directory: %v", err)
	}
	sdReal, err := filepath.EvalSymlinks(sdAbs)
	if err != nil {
		sdReal = sdAbs
	}
	if within(real, sdReal) || within(sdReal, real) {
		return "", NewError(protocol.CodeInvalid, "workspace and daemon state directory must not contain each other")
	}
	return real, nil
}

func within(child, parent string) bool {
	rel, err := filepath.Rel(parent, child)
	if err != nil {
		return false
	}
	return rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)))
}

func validateCWD(workspace, cwd string) error {
	info, err := os.Stat(filepath.Join(workspace, cwd))
	if err != nil || !info.IsDir() {
		return NewError(protocol.CodeInvalid, "cwd %q is not a directory in the workspace", cwd)
	}
	return nil
}

func newSessionID() string {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return fmt.Sprintf("sb_%d", time.Now().UnixNano())
	}
	return "sb_" + hex.EncodeToString(b[:])
}

func roundMs(d time.Duration) float64 {
	return float64(d.Microseconds()) / 1000.0
}

func appendWarning(warnings []string, msg string) []string {
	for _, w := range warnings {
		if w == msg {
			return warnings
		}
	}
	return append(warnings, msg)
}

// cleanFileBasedBuildDirs removes compiler build directories left by file-based
// runtimes (Go, Rust) when a run times out or is killed before cleanup.
func cleanFileBasedBuildDirs(root string) {
	if strings.TrimSpace(root) == "" {
		return
	}
	for attempt := 0; attempt < 5; attempt++ {
		found := false
		_ = filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
			if err != nil {
				return nil
			}
			if d.IsDir() && (d.Name() == ".sb-go" || d.Name() == ".sb-rs") {
				found = true
				if err := os.RemoveAll(path); err != nil {
					// retry later
				}
				return filepath.SkipDir
			}
			return nil
		})
		// check if any remain
		remaining := false
		_ = filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
			if err != nil {
				return nil
			}
			if d.IsDir() && (d.Name() == ".sb-go" || d.Name() == ".sb-rs") {
				remaining = true
			}
			return nil
		})
		if !remaining {
			return
		}
		time.Sleep(50 * time.Millisecond)
		_ = found
	}
}

// hostSnapshot records size+mtime for regular files in the workspace.
func hostSnapshot(workspace string) map[string]hostEntry {
	out := make(map[string]hostEntry)
	_ = filepath.WalkDir(workspace, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if path != workspace && d.IsDir() && skippedDirNames[d.Name()] {
			return filepath.SkipDir
		}
		if d.IsDir() {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			return nil
		}
		if !info.Mode().IsRegular() {
			return nil
		}
		rel, err := filepath.Rel(workspace, path)
		if err != nil {
			return nil
		}
		out[filepath.ToSlash(rel)] = hostEntry{Size: info.Size(), Mtime: info.ModTime().UnixNano()}
		return nil
	})
	return out
}

// hostSnapshotFromTree derives a host snapshot from an already-walked snapshotTree,
// avoiding a second full filesystem walk during session creation.
func hostSnapshotFromTree(tree map[string]treeEntry) map[string]hostEntry {
	out := make(map[string]hostEntry, len(tree))
	for rel, e := range tree {
		if e.Kind != kindFile {
			continue
		}
		out[rel] = hostEntry{Size: e.Size, Mtime: e.Mtime}
	}
	return out
}

// hostChanged reports whether the workspace differs from the stored snapshot.
func hostChanged(workspace string, snap map[string]hostEntry) bool {
	cur := hostSnapshot(workspace)
	if len(cur) != len(snap) {
		return true
	}
	for k, v := range snap {
		if cur[k] != v {
			return true
		}
	}
	return false
}

// mergeVolumes adds volume entries that are not already known by sandboxPath.
// Sessions keep volumes from earlier runs so mountpoint artifacts stay out of
// later diffs and commits.
func mergeVolumes(existing, add []protocol.Volume) []protocol.Volume {
	out := append([]protocol.Volume(nil), existing...)
	for _, v := range add {
		found := false
		for _, e := range out {
			if e.SandboxPath == v.SandboxPath {
				found = true
				break
			}
		}
		if !found {
			out = append(out, v)
		}
	}
	return out
}

func filterVolumeChanges(changes []rawChange, volumes []protocol.Volume) []rawChange {
	if len(volumes) == 0 {
		return changes
	}
	prefixes := make([]string, 0, len(volumes))
	for _, v := range volumes {
		sp := filepath.ToSlash(filepath.Clean(v.SandboxPath))
		if sp == "." || sp == "" {
			continue
		}
		prefixes = append(prefixes, sp)
	}
	if len(prefixes) == 0 {
		return changes
	}
	out := make([]rawChange, 0, len(changes))
	for _, c := range changes {
		excluded := false
		for _, prefix := range prefixes {
			if c.Path == prefix || strings.HasPrefix(c.Path, prefix+"/") {
				excluded = true
				break
			}
		}
		if !excluded {
			out = append(out, c)
		}
	}
	return out
}
