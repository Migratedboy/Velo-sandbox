package daemon

import (
	"context"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"testing"
	"time"

	"sandboxengine/internal/engine"
	"sandboxengine/internal/protocol"
)

type fakeEngine struct {
	mu          sync.Mutex
	lastRun     protocol.RunPayload
	runResult   protocol.RunResult
	runErr      error
	diffResult  protocol.DiffResult
	diffErr     error
	commitCalls int
	commitErr   error
	killedID    string
	lastDiffID  string
}

func (f *fakeEngine) Run(ctx context.Context, p protocol.RunPayload) (protocol.RunResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.lastRun = p
	return f.runResult, f.runErr
}

func (f *fakeEngine) RunStream(ctx context.Context, p protocol.RunPayload, onChunk func(stream, data string)) (protocol.RunResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.lastRun = p
	return f.runResult, f.runErr
}

func (f *fakeEngine) Diff(ctx context.Context, sandboxID string) (protocol.DiffResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.lastDiffID = sandboxID
	return f.diffResult, f.diffErr
}

func (f *fakeEngine) Commit(ctx context.Context, sandboxID string) (protocol.DiffResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.commitCalls++
	return f.diffResult, f.commitErr
}

func (f *fakeEngine) Kill(ctx context.Context, sandboxID string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.killedID = sandboxID
	return nil
}

func (f *fakeEngine) Close() error { return nil }

func startTestServer(t *testing.T, srv *Server) (string, func()) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- srv.Serve(ctx, ln) }()
	var once sync.Once
	stop := func() {
		once.Do(func() {
			cancel()
			select {
			case err := <-done:
				if err != nil {
					t.Errorf("Serve returned error: %v", err)
				}
			case <-time.After(2 * time.Second):
				t.Error("Serve did not stop in time")
			}
		})
	}
	t.Cleanup(stop)
	return ln.Addr().String(), stop
}

func call(t *testing.T, addr string, req protocol.Request) protocol.Response {
	t.Helper()
	conn, err := net.DialTimeout("tcp", addr, 2*time.Second)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(3 * time.Second))
	if err := protocol.WriteMessage(conn, req); err != nil {
		t.Fatalf("write request: %v", err)
	}
	var resp protocol.Response
	if err := protocol.ReadMessage(conn, &resp); err != nil {
		t.Fatalf("read response: %v", err)
	}
	return resp
}

func mustPayload(t *testing.T, raw json.RawMessage, v any) {
	t.Helper()
	if len(raw) == 0 {
		t.Fatal("response payload is empty")
	}
	if err := json.Unmarshal(raw, v); err != nil {
		t.Fatalf("decode payload: %v", err)
	}
}

func TestPingIncludesRuntimeAvailability(t *testing.T) {
	srv := &Server{Engine: &fakeEngine{}, Version: "test-version"}
	addr, _ := startTestServer(t, srv)
	pong := call(t, addr, protocol.Request{ReqID: "p-runtimes", Op: protocol.OpPing})
	if !pong.OK {
		t.Fatalf("PING response = %+v", pong)
	}
	var ping protocol.PingResult
	mustPayload(t, pong.Payload, &ping)
	want := engine.RuntimeAvailability()
	if len(ping.Runtimes) != len(want) {
		t.Fatalf("ping runtimes = %+v, want %+v", ping.Runtimes, want)
	}
	for i := range want {
		if ping.Runtimes[i] != want[i] {
			t.Errorf("ping runtimes[%d] = %+v, want %+v", i, ping.Runtimes[i], want[i])
		}
	}
}

func TestDispatchAllOps(t *testing.T) {
	fake := &fakeEngine{
		runResult: protocol.RunResult{
			SandboxID:  "sb_1",
			Stdout:     "hi\n",
			ExitCode:   0,
			DurationMs: 1.5,
			FileDiffs:  []protocol.FileDiff{{Path: "a.txt", Change: "added", Content: "x"}},
		},
		diffResult: protocol.DiffResult{SandboxID: "sb_1", Files: []protocol.FileDiff{{Path: "a.txt", Change: "modified"}}},
	}
	srv := &Server{Engine: fake, Version: "test-version"}
	addr, _ := startTestServer(t, srv)

	pong := call(t, addr, protocol.Request{ReqID: "p1", Op: protocol.OpPing})
	if !pong.OK || pong.ReqID != "p1" {
		t.Fatalf("PING response = %+v", pong)
	}
	var ping protocol.PingResult
	mustPayload(t, pong.Payload, &ping)
	if ping.Version != "test-version" || ping.Platform != runtime.GOOS || ping.Protocol != protocol.Protocol {
		t.Errorf("ping payload = %+v", ping)
	}

	runReq := protocol.Request{ReqID: "r1", Op: protocol.OpRun, Payload: []byte(`{"workspace":"/tmp/ws","code":"echo hi","runtime":"bash","maxMemoryMiB":512,"maxCpuCores":1}`)}
	runResp := call(t, addr, runReq)
	if !runResp.OK || runResp.ReqID != "r1" {
		t.Fatalf("RUN response = %+v", runResp)
	}
	var runResult protocol.RunResult
	mustPayload(t, runResp.Payload, &runResult)
	if runResult.SandboxID != "sb_1" || runResult.Stdout != "hi\n" || len(runResult.FileDiffs) != 1 {
		t.Errorf("run result = %+v", runResult)
	}
	if fake.lastRun.Workspace != "/tmp/ws" || fake.lastRun.Code != "echo hi" || fake.lastRun.Runtime != "bash" || fake.lastRun.MaxMemoryMiB != 512 || fake.lastRun.MaxCPUCores != 1 {
		t.Errorf("engine got RunPayload %+v", fake.lastRun)
	}

	diffResp := call(t, addr, protocol.Request{ReqID: "d1", Op: protocol.OpDiff, Payload: []byte(`{"sandboxId":"sb_1"}`)})
	if !diffResp.OK {
		t.Fatalf("GET_DIFF response = %+v", diffResp)
	}
	if fake.lastDiffID != "sb_1" {
		t.Errorf("Diff got sandboxID %q", fake.lastDiffID)
	}
	var diff protocol.DiffResult
	mustPayload(t, diffResp.Payload, &diff)
	if diff.SandboxID != "sb_1" || len(diff.Files) != 1 {
		t.Errorf("diff result = %+v", diff)
	}

	commitResp := call(t, addr, protocol.Request{ReqID: "c1", Op: protocol.OpCommit, Payload: []byte(`{"sandboxId":"sb_1"}`)})
	if !commitResp.OK || fake.commitCalls != 1 {
		t.Fatalf("COMMIT response = %+v calls=%d", commitResp, fake.commitCalls)
	}

	killResp := call(t, addr, protocol.Request{ReqID: "k1", Op: protocol.OpKill, Payload: []byte(`{"sandboxId":"sb_1"}`)})
	if !killResp.OK || fake.killedID != "sb_1" {
		t.Fatalf("KILL response = %+v killed=%q", killResp, fake.killedID)
	}
	var kill protocol.KillResult
	mustPayload(t, killResp.Payload, &kill)
	if kill.SandboxID != "sb_1" || !kill.Killed {
		t.Errorf("kill result = %+v", kill)
	}
}

func TestDispatchErrors(t *testing.T) {
	fake := &fakeEngine{
		runErr:  engine.NewError(protocol.CodeSetup, "landlock denied"),
		diffErr: engine.NewError(protocol.CodeNotFound, "missing sandbox"),
	}
	srv := &Server{Engine: fake, Version: "test"}
	addr, _ := startTestServer(t, srv)

	runResp := call(t, addr, protocol.Request{ReqID: "r1", Op: protocol.OpRun, Payload: []byte(`{"code":"x"}`)})
	if runResp.OK || runResp.Error == nil || runResp.Error.Code != protocol.CodeSetup || runResp.Error.Message != "landlock denied" {
		t.Errorf("RUN error response = %+v", runResp)
	}
	diffResp := call(t, addr, protocol.Request{ReqID: "d1", Op: protocol.OpDiff, Payload: []byte(`{"sandboxId":"nope"}`)})
	if diffResp.OK || diffResp.Error == nil || diffResp.Error.Code != protocol.CodeNotFound {
		t.Errorf("GET_DIFF error response = %+v", diffResp)
	}
	badPayload := call(t, addr, protocol.Request{ReqID: "b1", Op: protocol.OpRun, Payload: []byte(`"not-an-object"`)})
	if badPayload.OK || badPayload.Error == nil || badPayload.Error.Code != protocol.CodeBadRequest {
		t.Errorf("bad payload response = %+v", badPayload)
	}
	unknown := call(t, addr, protocol.Request{ReqID: "u1", Op: "NOPE"})
	if unknown.OK || unknown.Error == nil || unknown.Error.Code != protocol.CodeInvalid {
		t.Errorf("unknown op response = %+v", unknown)
	}
	emptyOp := call(t, addr, protocol.Request{ReqID: "e1"})
	if emptyOp.OK || emptyOp.Error == nil || emptyOp.Error.Code != protocol.CodeInvalid {
		t.Errorf("empty op response = %+v", emptyOp)
	}
}

func TestAuditLog(t *testing.T) {
	fake := &fakeEngine{runResult: protocol.RunResult{SandboxID: "sb_1"}}
	logPath := filepath.Join(t.TempDir(), "audit.jsonl")
	srv := &Server{Engine: fake, Version: "test", AuditLog: logPath}
	addr, _ := startTestServer(t, srv)
	resp := call(t, addr, protocol.Request{ReqID: "r1", Op: protocol.OpPing})
	if !resp.OK {
		t.Fatalf("PING failed: %+v", resp)
	}
	data, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("read audit log: %v", err)
	}
	if len(data) == 0 {
		t.Fatal("audit log is empty")
	}
	var rec map[string]any
	if err := json.Unmarshal(data, &rec); err != nil {
		t.Fatalf("audit line not JSON: %v\n%s", err, string(data))
	}
	if rec["op"] != protocol.OpPing || rec["ok"] != true {
		t.Errorf("audit record = %+v", rec)
	}
}

func TestCommitConflict(t *testing.T) {
	fake := &fakeEngine{commitErr: engine.NewError(protocol.CodeConflict, "host changed")}
	srv := &Server{Engine: fake, Version: "test"}
	addr, _ := startTestServer(t, srv)
	resp := call(t, addr, protocol.Request{ReqID: "c1", Op: protocol.OpCommit, Payload: []byte(`{"sandboxId":"sb_1"}`)})
	if resp.OK || resp.Error == nil || resp.Error.Code != protocol.CodeConflict {
		t.Errorf("commit conflict response = %+v", resp)
	}
}

func TestTokenAuth(t *testing.T) {
	fake := &fakeEngine{runResult: protocol.RunResult{SandboxID: "sb_1"}}
	srv := &Server{Engine: fake, Token: "secret-token", Version: "test"}
	addr, _ := startTestServer(t, srv)

	noToken := call(t, addr, protocol.Request{ReqID: "1", Op: protocol.OpPing})
	if noToken.OK || noToken.Error == nil || noToken.Error.Code != protocol.CodeUnauth {
		t.Errorf("missing token response = %+v", noToken)
	}
	wrong := call(t, addr, protocol.Request{ReqID: "2", Op: protocol.OpRun, Payload: []byte(`{"code":"x"}`), Token: "wrong"})
	if wrong.OK || wrong.Error == nil || wrong.Error.Code != protocol.CodeUnauth {
		t.Errorf("wrong token response = %+v", wrong)
	}
	if fake.lastRun.Code != "" {
		t.Errorf("engine must not be called without a valid token: %+v", fake.lastRun)
	}
	good := call(t, addr, protocol.Request{ReqID: "3", Op: protocol.OpPing, Token: "secret-token"})
	if !good.OK {
		t.Errorf("valid token response = %+v", good)
	}
}
