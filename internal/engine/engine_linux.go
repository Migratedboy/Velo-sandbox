//go:build linux

package engine

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"sandboxengine/internal/protocol"
	"sandboxengine/internal/proxy"
)

// Without delegated cgroup v2, RLIMIT_NPROC counts every task owned by the
// host UID. Budget for 64 parallel sandboxes at maxProcesses each, plus
// headroom for host processes that start after the daemon. cgroup pids.max
// enforces the strict per-sandbox cap when cgroup v2 is available.
const (
	fallbackParallelSandboxes = 64
	fallbackHeadroom          = 256
)

type linuxEngine struct {
	opts        Options
	stateDir    string
	sessionsDir string
	cgroupRoot  string
	nprocLimit  int
	sensitive   []string
	cgSeq       atomic.Uint64
	idleCancel  context.CancelFunc

	mu       sync.Mutex
	sessions map[string]*linuxSession
}

type linuxSession struct {
	engine    *linuxEngine
	id        string
	workspace string
	dir       string
	upper     string
	work      string
	merged    string
	scratch   string

	volumes      []protocol.Volume
	hostSnapshot map[string]hostEntry
	baseTree     map[string]treeEntry
	lastUsed     time.Time

	proxySock  string
	proxyAllow string
	proxySrv   *proxy.Server

	ctx    context.Context
	cancel context.CancelFunc
	mu     sync.Mutex
	pool   *warmPool
	closed bool
}

type linuxWarmKey struct {
	Runtime      string            `json:"r"`
	CWD          string            `json:"c"`
	TimeoutMs    int               `json:"t"`
	MemoryMiB    int               `json:"m"`
	CPUCores     float64           `json:"cpu"`
	Env          map[string]string `json:"env,omitempty"`
	Secrets      []string          `json:"sec,omitempty"`
	Volumes      []protocol.Volume `json:"vol,omitempty"`
	NetworkAllow []string          `json:"net,omitempty"`
}

func (k linuxWarmKey) String() string {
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

	hostTasks := hostThreadCount(os.Getuid())
	e := &linuxEngine{
		opts:        opts,
		stateDir:    abs,
		sessionsDir: sessionsDir,
		cgroupRoot:  resolveCgroupRoot(),
		nprocLimit:  hostTasks + opts.MaxProcesses*fallbackParallelSandboxes + fallbackHeadroom,
		sensitive:   sensitiveHostPaths(),
		sessions:    make(map[string]*linuxSession),
	}
	if opts.IdleTTL > 0 {
		ctx, cancel := context.WithCancel(context.Background())
		e.idleCancel = cancel
		go e.idleReaper(ctx, opts.IdleTTL)
	}
	return e, nil
}

func (e *linuxEngine) Run(ctx context.Context, p protocol.RunPayload) (protocol.RunResult, error) {
	if err := applyRunDefaults(&p); err != nil {
		return protocol.RunResult{}, err
	}
	rt, err := resolveRuntime(p.Runtime)
	if err != nil {
		return protocol.RunResult{}, err
	}
	p.Runtime = rt.Name

	var s *linuxSession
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

	key := linuxWarmKey{Runtime: rt.Name, CWD: p.CWD, TimeoutMs: p.TimeoutMs, MemoryMiB: p.MaxMemoryMiB, CPUCores: p.MaxCPUCores, Env: p.Env, Secrets: p.Secrets, Volumes: p.Volumes, NetworkAllow: p.NetworkAllow}
	res, err := s.run(ctx, p, rt, key.String(), nil)
	if err != nil && isNew {
		e.destroySession(s.id)
	}
	return res, err
}

func (e *linuxEngine) RunStream(ctx context.Context, p protocol.RunPayload, onChunk func(stream, data string)) (protocol.RunResult, error) {
	if err := applyRunDefaults(&p); err != nil {
		return protocol.RunResult{}, err
	}
	rt, err := resolveRuntime(p.Runtime)
	if err != nil {
		return protocol.RunResult{}, err
	}
	p.Runtime = rt.Name

	var s *linuxSession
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
	key := linuxWarmKey{Runtime: rt.Name, CWD: p.CWD, TimeoutMs: p.TimeoutMs, MemoryMiB: p.MaxMemoryMiB, CPUCores: p.MaxCPUCores, Env: p.Env, Secrets: p.Secrets, Volumes: p.Volumes, NetworkAllow: p.NetworkAllow}
	res, err := s.run(ctx, p, rt, key.String(), onChunk)
	if err != nil && isNew {
		e.destroySession(s.id)
	}
	return res, err
}

func (e *linuxEngine) createSession(workspace string) (*linuxSession, error) {
	id := newSessionID()
	dir := filepath.Join(e.sessionsDir, id)
	baseTree, err := snapshotTree(workspace)
	if err != nil {
		return nil, NewError(protocol.CodeIO, "snapshot workspace: %v", err)
	}
	hs := hostSnapshotFromTree(baseTree)
	s := &linuxSession{
		engine:       e,
		id:           id,
		workspace:    workspace,
		dir:          dir,
		upper:        filepath.Join(dir, "upper"),
		work:         filepath.Join(dir, "work"),
		merged:       filepath.Join(dir, "merged"),
		scratch:      filepath.Join(dir, "scratch"),
		hostSnapshot: hs,
		baseTree:     baseTree,
		lastUsed:     time.Now(),
	}
	for _, d := range []string{s.dir, s.upper, s.work, s.merged, s.scratch} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			_ = forceRemoveAll(dir)
			return nil, NewError(protocol.CodeSetup, "create sandbox directory: %v", err)
		}
	}
	s.proxySock = filepath.Join(dir, "proxy.sock")
	s.proxyAllow = filepath.Join(dir, "proxy-allow.txt")
	if err := os.WriteFile(s.proxyAllow, nil, 0o600); err != nil {
		_ = forceRemoveAll(dir)
		return nil, NewError(protocol.CodeSetup, "create proxy allow file: %v", err)
	}
	srv, err := proxy.Start(s.proxySock, s.proxyAllow)
	if err != nil {
		_ = forceRemoveAll(dir)
		return nil, NewError(protocol.CodeSetup, "start egress proxy: %v", err)
	}
	s.proxySrv = srv
	s.ctx, s.cancel = context.WithCancel(context.Background())
	s.pool = newWarmPool(s.ctx, e.opts.WarmPoolSize, e.opts.WarmDelay, func(pctx context.Context, key string) (*warmWorker, error) {
		return e.spawnLinux(pctx, s, key)
	})
	e.mu.Lock()
	e.sessions[id] = s
	e.mu.Unlock()
	return s, nil
}

func (e *linuxEngine) idleReaper(ctx context.Context, ttl time.Duration) {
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
		var stale []*linuxSession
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

func (e *linuxEngine) getSession(id string) *linuxSession {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.sessions[id]
}

func (e *linuxEngine) detachSession(id string) *linuxSession {
	e.mu.Lock()
	defer e.mu.Unlock()
	s := e.sessions[id]
	delete(e.sessions, id)
	return s
}

func (e *linuxEngine) destroySession(id string) {
	s := e.detachSession(id)
	if s == nil {
		return
	}
	s.mu.Lock()
	s.shutdownLocked()
	s.mu.Unlock()
}

func (s *linuxSession) shutdownLocked() {
	if s.closed {
		return
	}
	s.closed = true
	s.cancel()
	s.pool.Close()
	if s.proxySrv != nil {
		_ = s.proxySrv.Close()
	}
	_ = forceRemoveAll(s.dir)
}

func (s *linuxSession) run(ctx context.Context, p protocol.RunPayload, rt Runtime, key string, onChunk func(stream, data string)) (protocol.RunResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return protocol.RunResult{}, NewError(protocol.CodeNotFound, "sandbox %q is not active", s.id)
	}
	s.lastUsed = time.Now()
	// Publish the per-session allow list for the filtering proxy.
	allowData := ""
	if len(p.NetworkAllow) > 0 {
		allowData = strings.Join(p.NetworkAllow, "\n") + "\n"
	}
	if err := writeFileAtomic(s.proxyAllow, []byte(allowData)); err != nil {
		return protocol.RunResult{}, NewError(protocol.CodeIO, "write proxy allow list: %v", err)
	}
	if err := validateCWD(s.workspace, p.CWD); err != nil {
		return protocol.RunResult{}, err
	}
	s.volumes = mergeVolumes(s.volumes, p.Volumes)

	started := time.Now()
	var w *warmWorker
	warmHit := false
	if rt.FileBased {
		var err error
		w, err = s.engine.spawnLinux(ctx, s, key)
		if err != nil {
			return protocol.RunResult{}, err
		}
	} else {
		w = s.pool.Acquire(key)
		warmHit = w != nil
		if w == nil {
			var err error
			w, err = s.engine.spawnLinux(ctx, s, key)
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
	// Redact secret values from output.
	redactSecretsInOutcome(&outcome, p.Secrets, s.engine.opts.SecretsProvider, s.engine.opts.SecretsFile)
	elapsed := time.Since(started)
	if rt.FileBased {
		w.killAndWait()
	} else if s.pool != nil {
		// Replenish the warm pool regardless of the run outcome: the worker has
		// already been consumed and must be replaced to avoid a slow leak.
		s.pool.Replenish(key)
	}
	cleanFileBasedBuildDirs(s.upper)
	if outcome.err != nil {
		return protocol.RunResult{}, outcome.err
	}

	changes, err := diffUpper(s.workspace, s.upper, s.baseTree)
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

func (e *linuxEngine) spawnLinux(ctx context.Context, s *linuxSession, key string) (*warmWorker, error) {
	var k linuxWarmKey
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
	env := runtimeEnv(rt, s.merged, s.scratch)
	env = mergeRuntimeEnv(env, resolveSecretEnv(k.Secrets, e.opts.SecretsProvider, e.opts.SecretsFile))
	env = mergeRuntimeEnv(env, k.Env)
	env = mergeRuntimeEnv(env, proxyEnv(k.NetworkAllow))

	cfg := linuxChildConfig{
		Workspace:       s.workspace,
		Merged:          s.merged,
		Upper:           s.upper,
		Work:            s.work,
		Scratch:         s.scratch,
		CWD:             k.CWD,
		Exe:             rt.Real,
		ExeName:         filepath.Base(rt.Real),
		Args:            rt.Args,
		Env:             env,
		RuntimeRoot:     rt.Prefix,
		SensitivePaths:  e.sensitive,
		Volumes:         k.Volumes,
		NetworkAllow:    k.NetworkAllow,
		ProxySocket:     s.proxySock,
		MemoryMiB:       k.MemoryMiB,
		CPUCores:        k.CPUCores,
		TimeoutMs:       k.TimeoutMs,
		NProcLimit:      e.nprocLimit,
		AllowDegradedFS: e.opts.AllowDegradedFS,
		ForceDegradedFS: os.Getenv("SANDBOX_ENGINE_FORCE_DEGRADED_FS") == "1",
	}
	raw, err := json.Marshal(cfg)
	if err != nil {
		return nil, NewError(protocol.CodeInternal, "encode helper config: %v", err)
	}

	exe, err := os.Executable()
	if err != nil {
		return nil, NewError(protocol.CodeSetup, "locate sandboxd binary: %v", err)
	}

	cmd := exec.CommandContext(ctx, exe, "__sandbox-child")
	cmd.Env = []string{"SANDBOX_CHILD_CONFIG=" + base64.RawURLEncoding.EncodeToString(raw)}
	if os.Getenv("SANDBOX_DEBUG") == "1" {
		cmd.Env = append(cmd.Env, "SANDBOX_DEBUG=1")
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Cloneflags: syscall.CLONE_NEWUSER | syscall.CLONE_NEWNS | syscall.CLONE_NEWPID |
			syscall.CLONE_NEWNET | syscall.CLONE_NEWIPC | syscall.CLONE_NEWUTS,
		UidMappings:                []syscall.SysProcIDMap{{ContainerID: 0, HostID: os.Getuid(), Size: 1}},
		GidMappings:                []syscall.SysProcIDMap{{ContainerID: 0, HostID: os.Getgid(), Size: 1}},
		GidMappingsEnableSetgroups: false,
		Setpgid:                    true,
	}

	warnings := make([]string, 0, 3)
	if e.opts.AllowDegradedFS {
		warnings = append(warnings, "degraded filesystem isolation enabled: Landlock is optional and path masks are the fallback")
	}
	cgID := fmt.Sprintf("%s-%d", s.id, e.cgSeq.Add(1))
	cg := newCgroup(e.cgroupRoot, cgID, k.MemoryMiB, k.CPUCores, e.opts.MaxProcesses)
	if warn := cg.warning(); warn != "" {
		warnings = append(warnings, warn)
	}
	var cgDir *os.File
	if cg.active() {
		f, err := os.Open(cg.path)
		if err != nil {
			warnings = append(warnings, "cgroup v2 open failed ("+err.Error()+"): caps fall back to rlimits and timeout")
			cg.remove()
		} else {
			cgDir = f
			// clone3(CLONE_INTO_CGROUP) puts the helper directly in the leaf cgroup.
			// Writing cgroup.procs later fails when the source cgroup is not delegated.
			cmd.SysProcAttr.UseCgroupFD = true
			cmd.SysProcAttr.CgroupFD = int(f.Fd())
		}
	}
	cleanup := func() {
		cg.kill()
		cg.remove()
	}

	w, err := newWarmWorker(cmd, cleanup, warnings)
	if cgDir != nil {
		_ = cgDir.Close()
	}
	if err != nil {
		return nil, NewError(protocol.CodeSetup, "start sandbox helper: %v", err)
	}
	return w, nil
}

// proxyEnv returns the proxy environment for networkAllow runs. It is merged
// like user env, so these values replace any proxy variables the caller set.
func proxyEnv(allow []string) map[string]string {
	if len(allow) == 0 {
		return nil
	}
	addr := "http://" + proxy.BridgeAddr
	return map[string]string{
		"HTTP_PROXY": addr, "HTTPS_PROXY": addr, "ALL_PROXY": addr, "NO_PROXY": "localhost,127.0.0.1",
		"http_proxy": addr, "https_proxy": addr, "all_proxy": addr, "no_proxy": "localhost,127.0.0.1",
	}
}

// writeFileAtomic replaces path in one rename so the proxy never reads a
// partially written allow list.
func writeFileAtomic(path string, data []byte) error {
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func (e *linuxEngine) Diff(ctx context.Context, sandboxID string) (protocol.DiffResult, error) {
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
	changes, err := diffUpper(s.workspace, s.upper, s.baseTree)
	if err != nil {
		return protocol.DiffResult{}, NewError(protocol.CodeIO, "compute file diff: %v", err)
	}
	changes = filterVolumeChanges(changes, s.volumes)
	return protocol.DiffResult{SandboxID: s.id, Files: materializeDiffs(changes)}, nil
}

func (e *linuxEngine) Commit(ctx context.Context, sandboxID string) (protocol.DiffResult, error) {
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
	changes, err := diffUpper(s.workspace, s.upper, s.baseTree)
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

func (e *linuxEngine) Kill(ctx context.Context, sandboxID string) error {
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

func (e *linuxEngine) Close() error {
	if e.idleCancel != nil {
		e.idleCancel()
	}
	e.mu.Lock()
	sessions := make([]*linuxSession, 0, len(e.sessions))
	for _, s := range e.sessions {
		sessions = append(sessions, s)
	}
	e.sessions = make(map[string]*linuxSession)
	e.mu.Unlock()
	for _, s := range sessions {
		s.mu.Lock()
		s.shutdownLocked()
		s.mu.Unlock()
	}
	return nil
}

// hostThreadCount sums threads owned by uid so RLIMIT_NPROC can cap sandbox tasks
// without blocking the user's existing processes.
func hostThreadCount(uid int) int {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return 0
	}
	total := 0
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		if _, err := strconv.Atoi(entry.Name()); err != nil {
			continue
		}
		data, err := os.ReadFile(filepath.Join("/proc", entry.Name(), "status"))
		if err != nil {
			continue
		}
		realUID := -1
		threads := 0
		for _, line := range strings.Split(string(data), "\n") {
			if strings.HasPrefix(line, "Uid:") {
				fields := strings.Fields(line)
				if len(fields) >= 2 {
					if v, err := strconv.Atoi(fields[1]); err == nil {
						realUID = v
					}
				}
			} else if strings.HasPrefix(line, "Threads:") {
				fields := strings.Fields(line)
				if len(fields) >= 2 {
					if v, err := strconv.Atoi(fields[1]); err == nil {
						threads = v
					}
				}
			}
		}
		if realUID == uid {
			total += threads
		}
	}
	return total
}

func sensitiveHostPaths() []string {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return nil
	}
	candidates := []string{
		".ssh", ".aws", ".gnupg", ".kube", ".docker", ".azure",
		".netrc", ".npmrc", ".git-credentials", ".bash_history", ".zsh_history",
		filepath.Join(".config", "gcloud"), filepath.Join(".config", "gh"),
	}
	out := make([]string, 0, len(candidates))
	for _, c := range candidates {
		p := filepath.Join(home, c)
		if _, err := os.Lstat(p); err == nil {
			out = append(out, p)
		}
	}
	return out
}
