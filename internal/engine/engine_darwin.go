//go:build darwin

package engine

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"sandboxengine/internal/protocol"
)

const darwinSeatbeltWarning = "macOS Seatbelt backend: RAM/CPU caps are not hard-enforced; use the microVM backend for hostile code"

type darwinEngine struct {
	opts        Options
	stateDir    string
	sessionsDir string

	mu         sync.Mutex
	sessions   map[string]*darwinSession
	idleCancel context.CancelFunc
}

type darwinSession struct {
	engine    *darwinEngine
	id        string
	workspace string
	dir       string
	work      string
	scratch   string
	volumes   []protocol.Volume

	hostSnapshot map[string]hostEntry
	baseTree     map[string]treeEntry
	lastUsed     time.Time

	ctx    context.Context
	cancel context.CancelFunc
	mu     sync.Mutex
	pool   *warmPool
	closed bool
}

type darwinWarmKey struct {
	Runtime      string            `json:"r"`
	CWD          string            `json:"c"`
	Env          map[string]string `json:"env,omitempty"`
	Secrets      []string          `json:"sec,omitempty"`
	Volumes      []protocol.Volume `json:"vol,omitempty"`
	NetworkAllow []string          `json:"net,omitempty"`
}

func (k darwinWarmKey) String() string {
	b, _ := json.Marshal(k)
	return string(b)
}

func newPlatformEngine(opts Options) (Engine, error) {
	opts = opts.withDefaults()
	abs, err := filepath.Abs(opts.StateDir)
	if err != nil {
		return nil, NewError(protocol.CodeSetup, "state directory: %v", err)
	}
	if err := os.MkdirAll(abs, 0o700); err != nil {
		return nil, NewError(protocol.CodeSetup, "create state directory: %v", err)
	}
	opts.StateDir = abs
	sessionsDir := filepath.Join(abs, "sessions")
	if err := os.MkdirAll(sessionsDir, 0o700); err != nil {
		return nil, NewError(protocol.CodeSetup, "create sessions directory: %v", err)
	}
	cleanStaleSessions(sessionsDir, 24)
	e := &darwinEngine{
		opts:        opts,
		stateDir:    abs,
		sessionsDir: sessionsDir,
		sessions:    make(map[string]*darwinSession),
	}
	if opts.IdleTTL > 0 {
		ctx, cancel := context.WithCancel(context.Background())
		e.idleCancel = cancel
		go e.idleReaper(ctx, opts.IdleTTL)
	}
	return e, nil
}

func (e *darwinEngine) Run(ctx context.Context, p protocol.RunPayload) (protocol.RunResult, error) {
	if err := applyRunDefaults(&p); err != nil {
		return protocol.RunResult{}, err
	}
	rt, err := resolveRuntime(p.Runtime)
	if err != nil {
		return protocol.RunResult{}, err
	}
	p.Runtime = rt.Name

	var s *darwinSession
	isNew := false
	if strings.TrimSpace(p.SandboxID) == "" {
		ws, err := validateWorkspace(p.Workspace, e.stateDir)
		if err != nil {
			return protocol.RunResult{}, err
		}
		if err := validateCWD(ws, p.CWD); err != nil {
			return protocol.RunResult{}, err
		}
		s, err = e.createSession(ws)
		if err != nil {
			return protocol.RunResult{}, err
		}
		isNew = true
	} else {
		s = e.getSession(p.SandboxID)
		if s == nil {
			return protocol.RunResult{}, NewError(protocol.CodeNotFound, "sandbox %q not found", p.SandboxID)
		}
	}

	key := darwinWarmKey{Runtime: rt.Name, CWD: p.CWD, Env: p.Env, Secrets: p.Secrets, Volumes: p.Volumes, NetworkAllow: p.NetworkAllow}
	res, err := s.run(ctx, p, key.String(), nil)
	if err != nil && isNew {
		e.destroySession(s.id)
	}
	return res, err
}

func (e *darwinEngine) RunStream(ctx context.Context, p protocol.RunPayload, onChunk func(stream, data string)) (protocol.RunResult, error) {
	if err := applyRunDefaults(&p); err != nil {
		return protocol.RunResult{}, err
	}
	rt, err := resolveRuntime(p.Runtime)
	if err != nil {
		return protocol.RunResult{}, err
	}
	p.Runtime = rt.Name

	var s *darwinSession
	isNew := false
	if strings.TrimSpace(p.SandboxID) == "" {
		ws, err := validateWorkspace(p.Workspace, e.stateDir)
		if err != nil {
			return protocol.RunResult{}, err
		}
		if err := validateCWD(ws, p.CWD); err != nil {
			return protocol.RunResult{}, err
		}
		s, err = e.createSession(ws)
		if err != nil {
			return protocol.RunResult{}, err
		}
		isNew = true
	} else {
		s = e.getSession(p.SandboxID)
		if s == nil {
			return protocol.RunResult{}, NewError(protocol.CodeNotFound, "sandbox %q not found", p.SandboxID)
		}
	}

	// Publish the session ID early so a client can cancel an in-flight run.
	if onChunk != nil {
		onChunk("started", s.id)
	}
	key := darwinWarmKey{Runtime: rt.Name, CWD: p.CWD, Env: p.Env, Secrets: p.Secrets, Volumes: p.Volumes, NetworkAllow: p.NetworkAllow}
	res, err := s.run(ctx, p, key.String(), onChunk)
	if err != nil && isNew {
		e.destroySession(s.id)
	}
	return res, err
}

func (e *darwinEngine) createSession(workspace string) (*darwinSession, error) {
	id := newSessionID()
	dir := filepath.Join(e.sessionsDir, id)
	work := filepath.Join(dir, "work")
	scratch := filepath.Join(dir, "scratch")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, NewError(protocol.CodeSetup, "create sandbox directory: %v", err)
	}
	if err := cloneWorkspace(workspace, work); err != nil {
		_ = forceRemoveAll(dir)
		return nil, NewError(protocol.CodeSetup, "clone workspace: %v", err)
	}
	if err := os.MkdirAll(scratch, 0o700); err != nil {
		_ = forceRemoveAll(dir)
		return nil, NewError(protocol.CodeSetup, "create scratch directory: %v", err)
	}
	baseTree, err := snapshotTree(workspace)
	if err != nil {
		_ = forceRemoveAll(dir)
		return nil, NewError(protocol.CodeIO, "snapshot workspace: %v", err)
	}
	s := &darwinSession{
		engine:       e,
		id:           id,
		workspace:    workspace,
		dir:          dir,
		work:         work,
		scratch:      scratch,
		hostSnapshot: hostSnapshotFromTree(baseTree),
		baseTree:     baseTree,
		lastUsed:     time.Now(),
	}
	s.ctx, s.cancel = context.WithCancel(context.Background())
	s.pool = newWarmPool(s.ctx, e.opts.WarmPoolSize, e.opts.WarmDelay, func(pctx context.Context, key string) (*warmWorker, error) {
		return e.spawnDarwin(pctx, s, key)
	})
	e.mu.Lock()
	e.sessions[id] = s
	e.mu.Unlock()
	return s, nil
}

func (e *darwinEngine) idleReaper(ctx context.Context, ttl time.Duration) {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		now := time.Now()
		e.mu.Lock()
		var stale []*darwinSession
		for _, s := range e.sessions {
			s.mu.Lock()
			if !s.closed && !s.lastUsed.IsZero() && now.Sub(s.lastUsed) > ttl {
				stale = append(stale, s)
			}
			s.mu.Unlock()
		}
		e.mu.Unlock()
		for _, s := range stale {
			e.destroySession(s.id)
		}
	}
}

func (e *darwinEngine) getSession(id string) *darwinSession {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.sessions[id]
}

func (e *darwinEngine) detachSession(id string) *darwinSession {
	e.mu.Lock()
	defer e.mu.Unlock()
	s := e.sessions[id]
	delete(e.sessions, id)
	return s
}

func (e *darwinEngine) destroySession(id string) {
	s := e.detachSession(id)
	if s == nil {
		return
	}
	s.mu.Lock()
	s.shutdownLocked()
	s.mu.Unlock()
}

func (s *darwinSession) shutdownLocked() {
	if s.closed {
		return
	}
	s.closed = true
	s.cancel()
	s.pool.Close()
	_ = forceRemoveAll(s.dir)
}

func (s *darwinSession) run(ctx context.Context, p protocol.RunPayload, key string, onChunk func(stream, data string)) (protocol.RunResult, error) {
	rt, _ := resolveRuntime(p.Runtime)
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return protocol.RunResult{}, NewError(protocol.CodeNotFound, "sandbox %q is not active", s.id)
	}
	s.lastUsed = time.Now()
	if err := validateCWD(s.workspace, p.CWD); err != nil {
		return protocol.RunResult{}, err
	}

	started := time.Now()
	var w *warmWorker
	warmHit := false
	if rt.FileBased {
		var err error
		w, err = s.engine.spawnDarwin(ctx, s, key)
		if err != nil {
			return protocol.RunResult{}, err
		}
	} else {
		w = s.pool.Acquire(key)
		warmHit = w != nil
		if w == nil {
			var err error
			w, err = s.engine.spawnDarwin(ctx, s, key)
			if err != nil {
				return protocol.RunResult{}, err
			}
		}
	}
	warnings := append([]string(nil), w.warnings...)
	runCtx, cancelRun := context.WithCancel(ctx)
	stopAfter := context.AfterFunc(s.ctx, cancelRun)
	outcome := runWarmWorker(runCtx, w, p.Code, time.Duration(p.TimeoutMs)*time.Millisecond, onChunk)
	stopAfter()
	cancelRun()
	s.volumes = mergeVolumes(s.volumes, p.Volumes)
	redactSecretsInOutcome(&outcome, p.Secrets, s.engine.opts.SecretsProvider, s.engine.opts.SecretsFile)
	elapsed := time.Since(started)
	if rt.FileBased {
		w.killAndWait()
	} else if s.pool != nil {
		s.pool.Replenish(key)
	}
	cleanFileBasedBuildDirs(s.work)
	if outcome.err != nil {
		return protocol.RunResult{}, outcome.err
	}

	changes, err := diffTrees(s.workspace, s.work, s.baseTree)
	if err != nil {
		return protocol.RunResult{}, NewError(protocol.CodeIO, "compute file diff: %v", err)
	}
	changes = filterVolumeChanges(changes, s.volumes)
	diffs := materializeDiffs(changes)

	return protocol.RunResult{
		SandboxID:  s.id,
		Stdout:     outcome.stdout,
		Stderr:     outcome.stderr,
		ExitCode:   outcome.exitCode,
		DurationMs: roundMs(elapsed),
		TimedOut:   outcome.timedOut,
		Truncated:  outcome.truncated,
		WarmHit:    warmHit,
		Warnings:   warnings,
		FileDiffs:  diffs,
	}, nil
}

func (e *darwinEngine) spawnDarwin(ctx context.Context, s *darwinSession, key string) (*warmWorker, error) {
	var k darwinWarmKey
	if err := json.Unmarshal([]byte(key), &k); err != nil {
		return nil, NewError(protocol.CodeInternal, "decode warm key: %v", err)
	}
	rt, err := resolveRuntime(k.Runtime)
	if err != nil {
		return nil, err
	}
	if err := validateCWD(s.workspace, k.CWD); err != nil {
		return nil, err
	}
	if _, err := os.Stat("/usr/bin/sandbox-exec"); err != nil {
		return nil, NewError(protocol.CodeUnsupported, "macOS sandbox-exec is not available; install a macOS release with Seatbelt or use the microVM backend")
	}
	workDir := filepath.Join(s.work, filepath.FromSlash(k.CWD))
	// Materialize volume mounts as symlinks so the host directory is reachable
	// at sandboxPath inside the work clone (matching the Linux bind-mount contract).
	for _, v := range k.Volumes {
		rel, err := safeRelPath(v.SandboxPath)
		if err != nil {
			return nil, NewError(protocol.CodeBadRequest, "invalid volume sandboxPath %q: %v", v.SandboxPath, err)
		}
		target := filepath.Join(s.work, filepath.FromSlash(rel))
		_ = os.RemoveAll(target)
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return nil, NewError(protocol.CodeSetup, "prepare volume path: %v", err)
		}
		if err := os.Symlink(v.HostPath, target); err != nil {
			return nil, NewError(protocol.CodeSetup, "link volume %q: %v", v.HostPath, err)
		}
	}
	home, _ := os.UserHomeDir()
	profile, netWarnings := darwinProfile(s.work, s.scratch, rt.Prefix, home, k.Volumes, k.NetworkAllow)

	args := append([]string{"-p", profile, rt.Real}, rt.Args...)
	cmd := exec.CommandContext(ctx, "/usr/bin/sandbox-exec", args...)
	cmd.Dir = workDir
	cmd.Env = mergeRuntimeEnv(mergeRuntimeEnv(runtimeEnv(rt, s.work, s.scratch), resolveSecretEnv(k.Secrets, e.opts.SecretsProvider, e.opts.SecretsFile)), k.Env)
	cmd.SysProcAttr = darwinSysProcAttr()

	warnings := append([]string{darwinSeatbeltWarning}, netWarnings...)
	w, err := newWarmWorker(cmd, nil, warnings)
	if err != nil {
		return nil, NewError(protocol.CodeSetup, "start sandbox-exec: %v", err)
	}
	return w, nil
}

func darwinProfile(work, scratch, runtimeRoot, home string, volumes []protocol.Volume, networkAllow []string) (string, []string) {
	var b strings.Builder
	q := func(p string) string { return sbplQuote(p) }
	b.WriteString("(version 1)\n")
	b.WriteString("(deny default)\n")
	b.WriteString("(allow process*)\n")
	b.WriteString("(allow signal (target self))\n")
	b.WriteString("(allow sysctl-read)\n")
	b.WriteString("(allow mach-lookup)\n")
	b.WriteString("(allow file-read-metadata)\n")
	b.WriteString("(allow file-map-executable)\n")
	b.WriteString("(allow file-read* (literal \"/\"))\n")
	b.WriteString("(allow file-read*\n")
	b.WriteString("  (subpath \"/usr\") (subpath \"/bin\") (subpath \"/sbin\") (subpath \"/System\")\n")
	b.WriteString("  (subpath \"/Library\") (subpath \"/private/etc\") (subpath \"/dev\")\n")
	b.WriteString("  (subpath \"/private/var\") (subpath \"/var\") (subpath \"/opt/homebrew\") (subpath \"/usr/local\")\n")
	b.WriteString("  (subpath \"/System/Volumes\")\n")
	b.WriteString("  (subpath " + q(runtimeRoot) + ") (subpath " + q(work) + ") (subpath " + q(scratch) + "))\n")
	if home != "" {
		b.WriteString("  (subpath " + q(filepath.Join(home, "Library")) + ")\n")
	}
	for _, v := range volumes {
		hp := v.HostPath
		if resolved, err := filepath.EvalSymlinks(hp); err == nil {
			hp = resolved
		}
		b.WriteString("  (subpath " + q(hp) + ")\n")
	}
	if home != "" {
		for _, sub := range []string{".ssh", ".aws", ".gnupg", ".kube", ".docker", ".azure", ".config", ".netrc", ".npmrc", ".git-credentials"} {
			b.WriteString("(deny file-read* (subpath " + q(filepath.Join(home, sub)) + "))\n")
		}
	}
	// Volumes: read access always; write access only when not read-only.
	writePaths := []string{work, scratch}
	for _, v := range volumes {
		if !v.ReadOnly {
			hp := v.HostPath
			if resolved, err := filepath.EvalSymlinks(hp); err == nil {
				hp = resolved
			}
			writePaths = append(writePaths, hp)
		}
	}
	var writeSB strings.Builder
	writeSB.WriteString("(allow file-write* ")
	for _, p := range writePaths {
		writeSB.WriteString("(subpath " + q(p) + ") ")
	}
	writeSB.WriteString("(literal \"/dev/null\"))\n")
	b.WriteString(writeSB.String())
	// Normalize networkAllow entries for Seatbelt, which only accepts "*" or
	// "localhost" as the host in a network address. Loopback IPs become
	// "localhost"; anything else is dropped with a warning instead of crashing.
	var validNet []string
	var warnings []string
	for _, target := range networkAllow {
		host, port, ok := splitHostPort(target)
		if !ok {
			warnings = append(warnings, "networkAllow entry "+strconv.Quote(target)+" is malformed and was ignored")
			continue
		}
		switch {
		case host == "*" || host == "localhost":
			validNet = append(validNet, target)
		case isLoopbackIP(host):
			validNet = append(validNet, "localhost"+portSuffix(port))
		default:
			warnings = append(warnings, "networkAllow entry "+strconv.Quote(target)+" uses a host or IP that macOS Seatbelt cannot express; only *, localhost, or loopback IPs are supported. Entry ignored.")
		}
	}
	if len(validNet) == 0 {
		b.WriteString("(deny network*)\n")
	} else {
		for _, target := range validNet {
			b.WriteString("(allow network-outbound (remote tcp \"" + target + "\"))\n")
			b.WriteString("(allow network-outbound (remote udp \"" + target + "\"))\n")
		}
		b.WriteString("(allow network* (local ip))\n")
		b.WriteString("(deny network*)\n")
	}
	return b.String(), warnings
}

func splitHostPort(target string) (string, string, bool) {
	if h, p, err := net.SplitHostPort(target); err == nil {
		return h, p, true
	}
	if strings.Contains(target, ":") {
		return "", "", false
	}
	return target, "", true
}

func portSuffix(port string) string {
	if port == "" {
		return ""
	}
	return ":" + port
}

func isLoopbackIP(host string) bool {
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func sbplQuote(s string) string {
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, `"`, `\"`)
	return `"` + s + `"`
}

func cloneWorkspace(src, dst string) error {
	// APFS clonefile via cp -c is copy-on-write and near-instant.
	if err := runCommandChecked("cp", "-c", "-R", src, dst); err == nil {
		return nil
	}
	_ = forceRemoveAll(dst)
	if err := runCommandChecked("cp", "-R", src, dst); err != nil {
		return err
	}
	return nil
}

func runCommandChecked(name string, args ...string) error {
	cmd := exec.Command(name, args...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("%s %s: %v: %s", name, strings.Join(args, " "), err, strings.TrimSpace(string(out)))
	}
	return nil
}

func (e *darwinEngine) Diff(ctx context.Context, sandboxID string) (protocol.DiffResult, error) {
	if strings.TrimSpace(sandboxID) == "" {
		return protocol.DiffResult{}, NewError(protocol.CodeInvalid, "sandboxId is required")
	}
	s := e.getSession(sandboxID)
	if s == nil {
		return protocol.DiffResult{}, NewError(protocol.CodeNotFound, "sandbox %q not found", sandboxID)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return protocol.DiffResult{}, NewError(protocol.CodeNotFound, "sandbox %q is not active", sandboxID)
	}
	changes, err := diffTrees(s.workspace, s.work, s.baseTree)
	if err != nil {
		return protocol.DiffResult{}, NewError(protocol.CodeIO, "compute file diff: %v", err)
	}
	changes = filterVolumeChanges(changes, s.volumes)
	return protocol.DiffResult{SandboxID: s.id, Files: materializeDiffs(changes)}, nil
}

func (e *darwinEngine) Commit(ctx context.Context, sandboxID string) (protocol.DiffResult, error) {
	if strings.TrimSpace(sandboxID) == "" {
		return protocol.DiffResult{}, NewError(protocol.CodeInvalid, "sandboxId is required")
	}
	s := e.getSession(sandboxID)
	if s == nil {
		return protocol.DiffResult{}, NewError(protocol.CodeNotFound, "sandbox %q not found", sandboxID)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return protocol.DiffResult{}, NewError(protocol.CodeNotFound, "sandbox %q is not active", sandboxID)
	}
	if hostChanged(s.workspace, s.hostSnapshot) {
		return protocol.DiffResult{}, NewError(protocol.CodeConflict, "host workspace changed during sandbox; commit aborted")
	}
	s.lastUsed = time.Now()
	changes, err := diffTrees(s.workspace, s.work, s.baseTree)
	if err != nil {
		return protocol.DiffResult{}, NewError(protocol.CodeIO, "compute file diff: %v", err)
	}
	changes = filterVolumeChanges(changes, s.volumes)
	files := materializeDiffs(changes)
	if err := commitChanges(s.workspace, changes); err != nil {
		return protocol.DiffResult{}, NewError(protocol.CodeIO, "commit changes: %v", err)
	}
	e.detachSession(s.id)
	s.shutdownLocked()
	return protocol.DiffResult{SandboxID: s.id, Files: files}, nil
}

func (e *darwinEngine) Kill(ctx context.Context, sandboxID string) error {
	s := e.detachSession(sandboxID)
	if s == nil {
		return nil
	}
	// Cancel before locking so an active run aborts its worker instead of holding s.mu.
	s.cancel()
	s.mu.Lock()
	s.shutdownLocked()
	s.mu.Unlock()
	return nil
}

func (e *darwinEngine) Close() error {
	if e.idleCancel != nil {
		e.idleCancel()
	}
	e.mu.Lock()
	sessions := make([]*darwinSession, 0, len(e.sessions))
	for _, s := range e.sessions {
		sessions = append(sessions, s)
	}
	e.sessions = make(map[string]*darwinSession)
	e.mu.Unlock()
	for _, s := range sessions {
		s.mu.Lock()
		s.shutdownLocked()
		s.mu.Unlock()
	}
	return nil
}
