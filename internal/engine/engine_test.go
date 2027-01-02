package engine

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"sandboxengine/internal/protocol"
)

func TestNewRejectsTooManyProcesses(t *testing.T) {
	_, err := New(Options{MaxProcesses: MaxProcessesLimit + 1})
	if err == nil || AsError(err).Code != protocol.CodeSetup {
		t.Fatalf("New(MaxProcesses too high) = %v, want %s", err, protocol.CodeSetup)
	}
}

func TestApplyRunDefaults(t *testing.T) {
	p := protocol.RunPayload{Code: "echo hi"}
	if err := applyRunDefaults(&p); err != nil {
		t.Fatalf("applyRunDefaults: %v", err)
	}
	if p.Runtime != "node" {
		t.Errorf("runtime = %q, want node", p.Runtime)
	}
	if p.TimeoutMs != 5000 || p.MaxMemoryMiB != 512 || p.MaxCPUCores != 1.0 || p.CWD != "." {
		t.Errorf("unexpected defaults: %+v", p)
	}

	custom := protocol.RunPayload{Code: "x", Runtime: "bash", CWD: "sub/./dir", TimeoutMs: 9000, MaxMemoryMiB: 1024, MaxCPUCores: 2.5}
	if err := applyRunDefaults(&custom); err != nil {
		t.Fatalf("applyRunDefaults custom: %v", err)
	}
	if custom.TimeoutMs != 9000 || custom.MaxMemoryMiB != 1024 || custom.MaxCPUCores != 2.5 {
		t.Errorf("custom values changed: %+v", custom)
	}
	if custom.CWD != filepath.Clean("sub/dir") {
		t.Errorf("cwd = %q, want cleaned sub/dir", custom.CWD)
	}
}

func TestApplyRunDefaultsRejectsBadInput(t *testing.T) {
	abs, err := filepath.Abs("x")
	if err != nil {
		t.Fatal(err)
	}
	cases := map[string]protocol.RunPayload{
		"empty code":    {Code: ""},
		"huge code":     {Code: strings.Repeat("a", MaxCodeBytes+1)},
		"small timeout": {Code: "x", TimeoutMs: 1},
		"large timeout": {Code: "x", TimeoutMs: MaxTimeoutMs + 1},
		"small memory":  {Code: "x", MaxMemoryMiB: 8},
		"large memory":  {Code: "x", MaxMemoryMiB: MaxMemoryMiB + 1},
		"small cpu":     {Code: "x", MaxCPUCores: 0.01},
		"large cpu":     {Code: "x", MaxCPUCores: 99},
		"dotdot cwd":    {Code: "x", CWD: ".."},
		"nested escape": {Code: "x", CWD: "a/../../b"},
		"absolute cwd":  {Code: "x", CWD: abs},
	}
	for name, p := range cases {
		p := p
		if err := applyRunDefaults(&p); err == nil {
			t.Errorf("%s: expected error", name)
		}
	}
}

func TestCleanCWD(t *testing.T) {
	good := map[string]string{"": ".", ".": ".", "sub": "sub", "sub/./dir": filepath.Clean("sub/dir")}
	for in, want := range good {
		got, err := cleanCWD(in)
		if err != nil || got != want {
			t.Errorf("cleanCWD(%q) = %q, %v; want %q, nil", in, got, err, want)
		}
	}
	for _, in := range []string{"..", "../x", "a/../../b"} {
		if _, err := cleanCWD(in); err == nil {
			t.Errorf("cleanCWD(%q): expected error", in)
		}
	}
}

func TestValidateWorkspace(t *testing.T) {
	root := t.TempDir()
	ws := filepath.Join(root, "ws")
	state := filepath.Join(root, "state")
	if err := os.MkdirAll(ws, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(state, 0o755); err != nil {
		t.Fatal(err)
	}
	got, err := validateWorkspace(ws, state)
	if err != nil {
		t.Fatalf("validateWorkspace: %v", err)
	}
	wantReal, err := filepath.EvalSymlinks(ws)
	if err != nil {
		t.Fatal(err)
	}
	if got != wantReal {
		t.Errorf("resolved workspace = %q, want %q", got, wantReal)
	}

	stateInWS := filepath.Join(ws, ".state")
	if err := os.MkdirAll(stateInWS, 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := validateWorkspace(ws, stateInWS); err == nil {
		t.Error("expected rejection when state directory is inside workspace")
	}
	wsInState := filepath.Join(state, "nested-ws")
	if err := os.MkdirAll(wsInState, 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := validateWorkspace(wsInState, state); err == nil {
		t.Error("expected rejection when workspace is inside state directory")
	}
	if _, err := validateWorkspace("", state); err == nil {
		t.Error("expected rejection for empty workspace")
	}
}

func TestLimitedBuffer(t *testing.T) {
	b := newLimitedBuffer(4)
	if n, err := b.Write([]byte("abcdef")); err != nil || n != 6 {
		t.Fatalf("Write = %d, %v; want 6, nil", n, err)
	}
	if _, err := b.Write([]byte("x")); err != nil {
		t.Fatal(err)
	}
	if b.String() != "abcd" || !b.Truncated() {
		t.Fatalf("buffer = %q truncated=%v; want abcd, true", b.String(), b.Truncated())
	}
}

func TestRuntimeEnvHasNoHostSecrets(t *testing.T) {
	t.Setenv("AWS_SECRET_ACCESS_KEY", "host-secret")
	rt := Runtime{Name: "node", Exe: "/opt/node/bin/node", Dir: "/opt/node/bin"}
	env := runtimeEnv(rt, "/sandbox/work", "/sandbox/tmp")
	joined := strings.Join(env, "\n")
	if strings.Contains(joined, "host-secret") || strings.Contains(joined, "AWS_SECRET_ACCESS_KEY") {
		t.Fatalf("host secret leaked into runtime env: %v", env)
	}
	for _, want := range []string{"HOME=/sandbox/work", "TMPDIR=/sandbox/tmp", "SANDBOXED=1"} {
		if !strings.Contains(joined, want) {
			t.Errorf("env missing %q: %v", want, env)
		}
	}
	if !strings.HasPrefix(joined, "PATH=/opt/node/bin") && !strings.Contains(joined, "PATH=/opt/node/bin"+string(os.PathListSeparator)) {
		t.Errorf("env PATH does not start with runtime dir: %v", env)
	}
}

func TestDiffTreesAndMaterializeDiffs(t *testing.T) {
	base := t.TempDir()
	work := t.TempDir()
	write := func(root, rel, content string) {
		p := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write(base, "a.txt", "one")
	write(base, "b.txt", "two")
	write(base, "sub/c.txt", "three")
	write(work, "a.txt", "one-changed")
	write(work, "sub/c.txt", "three")
	write(work, "new.txt", "new-file")
	write(work, "binary.bin", "\x00\x01\x02")

	changes, err := diffTrees(base, work, nil)
	if err != nil {
		t.Fatalf("diffTrees: %v", err)
	}
	byPath := map[string]rawChange{}
	for _, ch := range changes {
		byPath[ch.Path] = ch
	}
	if len(byPath) != 4 {
		t.Fatalf("changes = %+v, want 4 entries", changes)
	}
	if byPath["a.txt"].Change != "modified" || byPath["new.txt"].Change != "added" || byPath["b.txt"].Change != "deleted" || byPath["binary.bin"].Change != "added" {
		t.Fatalf("unexpected changes: %+v", byPath)
	}
	if _, ok := byPath["sub/c.txt"]; ok {
		t.Fatal("unchanged file should not be reported")
	}

	diffs := materializeDiffs(changes)
	diffByPath := map[string]protocol.FileDiff{}
	for _, d := range diffs {
		diffByPath[d.Path] = d
	}
	if diffByPath["a.txt"].Content != "one-changed" || diffByPath["a.txt"].Size != int64(len("one-changed")) {
		t.Errorf("a.txt diff = %+v", diffByPath["a.txt"])
	}
	if diffByPath["new.txt"].Content != "new-file" {
		t.Errorf("new.txt diff = %+v", diffByPath["new.txt"])
	}
	if diffByPath["binary.bin"].ContentBase64 != "AAEC" || diffByPath["binary.bin"].Content != "" || diffByPath["binary.bin"].ContentOmitted {
		t.Errorf("binary.bin diff = %+v", diffByPath["binary.bin"])
	}
	if diffByPath["a.txt"].Kind != "file" || diffByPath["a.txt"].Mode == "" {
		t.Errorf("a.txt metadata = %+v", diffByPath["a.txt"])
	}
	if diffByPath["b.txt"].Change != "deleted" {
		t.Errorf("b.txt diff = %+v", diffByPath["b.txt"])
	}
}

func TestCommitChanges(t *testing.T) {
	ws := t.TempDir()
	src := t.TempDir()
	write := func(root, rel, content string) {
		p := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write(ws, "old.txt", "old")
	write(ws, "del.txt", "bye")
	write(src, "old.txt", "new")
	write(src, "added.txt", "new-file")

	changes := []rawChange{
		{Path: "old.txt", Change: "modified", Src: filepath.Join(src, "old.txt")},
		{Path: "del.txt", Change: "deleted"},
		{Path: "added.txt", Change: "added", Src: filepath.Join(src, "added.txt")},
		{Path: "nested/dir/file.txt", Change: "added", Src: filepath.Join(src, "added.txt")},
	}
	if err := commitChanges(ws, changes); err != nil {
		t.Fatalf("commitChanges: %v", err)
	}
	read := func(rel string) string {
		data, err := os.ReadFile(filepath.Join(ws, filepath.FromSlash(rel)))
		if err != nil {
			t.Fatalf("read %s: %v", rel, err)
		}
		return string(data)
	}
	if got := read("old.txt"); got != "new" {
		t.Errorf("old.txt = %q, want new", got)
	}
	if got := read("added.txt"); got != "new-file" {
		t.Errorf("added.txt = %q, want new-file", got)
	}
	if got := read("nested/dir/file.txt"); got != "new-file" {
		t.Errorf("nested/dir/file.txt = %q, want new-file", got)
	}
	if _, err := os.Stat(filepath.Join(ws, "del.txt")); !os.IsNotExist(err) {
		t.Errorf("del.txt should be removed, stat err = %v", err)
	}

	// Path traversal and non-regular overwrite targets must be refused.
	if err := commitChanges(ws, []rawChange{{Path: "../escape.txt", Change: "added", Src: filepath.Join(src, "added.txt")}}); err == nil {
		t.Error("expected traversal refusal")
	}
	blockedDir := filepath.Join(ws, "blocked")
	if err := os.MkdirAll(blockedDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := commitChanges(ws, []rawChange{{Path: "blocked", Change: "added", Src: filepath.Join(src, "added.txt")}}); err == nil {
		t.Error("expected refusal to overwrite a directory")
	}
	srcDir := filepath.Join(src, "adir")
	if err := os.MkdirAll(srcDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := commitChanges(ws, []rawChange{{Path: "from-dir", Change: "added", Src: srcDir}}); err == nil {
		t.Error("expected refusal to commit a non-regular source")
	}
}

func TestSafeRelPath(t *testing.T) {
	for _, p := range []string{"", ".", "..", "../x", "a/../../b"} {
		if _, err := safeRelPath(p); err == nil {
			t.Errorf("safeRelPath(%q): expected error", p)
		}
	}
	if got, err := safeRelPath("a/b.txt"); err != nil || got != filepath.Clean("a/b.txt") {
		t.Errorf("safeRelPath(a/b.txt) = %q, %v", got, err)
	}
}

func TestValidateVolumes(t *testing.T) {
	cases := []struct {
		name string
		vol  protocol.Volume
		bad  bool
	}{
		{"valid relative", protocol.Volume{HostPath: "/tmp/h", SandboxPath: "vol"}, false},
		{"empty hostPath", protocol.Volume{HostPath: "", SandboxPath: "vol"}, true},
		{"empty sandboxPath", protocol.Volume{HostPath: "/tmp/h", SandboxPath: ""}, true},
		{"absolute sandboxPath", protocol.Volume{HostPath: "/tmp/h", SandboxPath: "/vol"}, filepath.IsAbs("/vol")},
		{"escape sandboxPath", protocol.Volume{HostPath: "/tmp/h", SandboxPath: "../x"}, true},
	}
	for _, c := range cases {
		err := validateVolumes([]protocol.Volume{c.vol})
		if c.bad && err == nil {
			t.Errorf("%s: expected error", c.name)
		}
		if !c.bad && err != nil {
			t.Errorf("%s: unexpected error %v", c.name, err)
		}
	}
	if err := validateVolumes(nil); err != nil {
		t.Errorf("nil volumes: %v", err)
	}
}

func TestValidateSecrets(t *testing.T) {
	if err := validateSecrets([]string{"API_KEY", "DB_PASS"}); err != nil {
		t.Errorf("valid secrets: %v", err)
	}
	if err := validateSecrets(nil); err != nil {
		t.Errorf("nil secrets: %v", err)
	}
	tooMany := make([]string, 33)
	for i := range tooMany {
		tooMany[i] = "S"
	}
	if err := validateSecrets(tooMany); err == nil {
		t.Error("expected error for too many secrets")
	}
	if err := validateSecrets([]string{"bad-name"}); err == nil {
		t.Error("expected error for invalid secret name")
	}
}

func TestResolveSecretEnv(t *testing.T) {
	t.Setenv("SANDBOX_SECRET_FOO", "bar-value")
	t.Setenv("SANDBOX_SECRET_EMPTY", "")
	got := resolveSecretEnv([]string{"FOO", "MISSING", "EMPTY"}, EnvSecretsProvider{}, "")
	if got == nil {
		t.Fatal("expected non-nil map")
	}
	if got["SANDBOX_SECRET_FOO"] != "bar-value" {
		t.Errorf("FOO = %q, want bar-value", got["SANDBOX_SECRET_FOO"])
	}
	if _, ok := got["SANDBOX_SECRET_MISSING"]; ok {
		t.Error("missing secret should be skipped")
	}
	if v, ok := got["SANDBOX_SECRET_EMPTY"]; !ok || v != "" {
		t.Errorf("empty secret value should be preserved, got %q, %v", v, ok)
	}
	if got2 := resolveSecretEnv(nil, nil, ""); got2 != nil {
		t.Errorf("nil names should return nil, got %v", got2)
	}
}

func TestRedactSecrets(t *testing.T) {
	if got := redactSecrets("token=secret123 and secret123", []string{"secret123"}); got != "token=*** and ***" {
		t.Errorf("redactSecrets = %q", got)
	}
	if got := redactSecrets("no secrets here", nil); got != "no secrets here" {
		t.Errorf("redactSecrets nil = %q", got)
	}
	if got := redactSecrets("empty", []string{""}); got != "empty" {
		t.Errorf("redactSecrets empty val = %q", got)
	}
}

func TestRedactSecretsInOutcome(t *testing.T) {
	t.Setenv("SANDBOX_SECRET_TOK", "shhhh")
	outcome := workerOutcome{stdout: "out shhhh", stderr: "err shhhh"}
	redactSecretsInOutcome(&outcome, []string{"TOK"}, nil, "")
	if outcome.stdout != "out ***" || outcome.stderr != "err ***" {
		t.Errorf("outcome = %+v", outcome)
	}
	// no secrets -> unchanged
	o2 := workerOutcome{stdout: "hi", stderr: "ho"}
	redactSecretsInOutcome(&o2, nil, nil, "")
	if o2.stdout != "hi" || o2.stderr != "ho" {
		t.Errorf("outcome2 = %+v", o2)
	}
}

func TestResolveRuntimeFileBased(t *testing.T) {
	cases := []struct {
		input    string
		compiler string
		wantName string
	}{
		{"rust", "rustc", "rust"},
		{"java", "java", "java"},
		{"go", "go", "go"},
	}
	for _, tc := range cases {
		if _, err := exec.LookPath(tc.compiler); err != nil {
			t.Skipf("%s not on PATH: %v", tc.compiler, err)
		}
		rt, err := resolveRuntime(tc.input)
		if err != nil {
			t.Fatalf("%s: resolveRuntime: %v", tc.input, err)
		}
		if rt.Name != tc.wantName {
			t.Errorf("%s: Name = %q, want %q", tc.input, rt.Name, tc.wantName)
		}
		if !rt.FileBased {
			t.Errorf("%s: FileBased = false, want true", tc.input)
		}
		if len(rt.Args) != 2 || rt.Args[0] != "-c" {
			t.Errorf("%s: Args = %v, want [-c <script>]", tc.input, rt.Args)
		}
		if !strings.Contains(rt.Args[1], "cat >") {
			t.Errorf("%s: script does not read stdin into a temp file", tc.input)
		}
	}
}

func TestCleanFileBasedBuildDirs(t *testing.T) {
	root := t.TempDir()
	for _, name := range []string{".sb-go", ".sb-rs"} {
		d := filepath.Join(root, "sub", name)
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(d, "out"), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	// unrelated dir must survive
	keep := filepath.Join(root, "keep")
	if err := os.MkdirAll(keep, 0o755); err != nil {
		t.Fatal(err)
	}
	cleanFileBasedBuildDirs(root)
	for _, name := range []string{".sb-go", ".sb-rs"} {
		if _, err := os.Stat(filepath.Join(root, "sub", name)); !os.IsNotExist(err) {
			t.Errorf("%s not removed: %v", name, err)
		}
	}
	if _, err := os.Stat(keep); err != nil {
		t.Errorf("unrelated dir removed: %v", err)
	}
}

func TestHostSnapshotAndHostChanged(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "a.txt"), []byte("one"), 0o644); err != nil {
		t.Fatal(err)
	}
	snap := hostSnapshot(root)
	if len(snap) != 1 {
		t.Fatalf("snapshot len = %d, want 1", len(snap))
	}
	if hostChanged(root, snap) {
		t.Error("expected no change immediately after snapshot")
	}
	// modify file
	if err := os.WriteFile(filepath.Join(root, "a.txt"), []byte("two"), 0o644); err != nil {
		t.Fatal(err)
	}
	if !hostChanged(root, snap) {
		t.Error("expected change after modifying file")
	}
	// add file
	if err := os.WriteFile(filepath.Join(root, "b.txt"), []byte("new"), 0o644); err != nil {
		t.Fatal(err)
	}
	if !hostChanged(root, snap) {
		t.Error("expected change after adding file")
	}
}

func TestFilterVolumeChanges(t *testing.T) {
	changes := []rawChange{
		{Path: "vol/hello.txt", Change: "added"},
		{Path: "vol", Change: "added", Kind: "symlink"},
		{Path: "other.txt", Change: "modified"},
		{Path: "vol/sub/x", Change: "added"},
	}
	vols := []protocol.Volume{{HostPath: "/h", SandboxPath: "vol"}}
	got := filterVolumeChanges(changes, vols)
	if len(got) != 1 || got[0].Path != "other.txt" {
		t.Errorf("filtered = %+v", got)
	}
	if got2 := filterVolumeChanges(changes, nil); len(got2) != len(changes) {
		t.Errorf("nil volumes should pass through")
	}
}
