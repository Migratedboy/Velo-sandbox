// Package daemon serves the framed JSON protocol over a Unix socket or loopback TCP.
package daemon

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"sandboxengine/internal/engine"
	"sandboxengine/internal/protocol"
)

// Server dispatches protocol requests to an engine.
type Server struct {
	Engine   engine.Engine
	Token    string
	Version  string
	AuditLog string
}

func (s *Server) audit(op, reqID string, ok bool, code string) {
	if s.AuditLog == "" {
		return
	}
	f, err := os.OpenFile(s.AuditLog, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return
	}
	defer f.Close()
	rec := map[string]any{"ts": time.Now().UTC().Format(time.RFC3339), "op": op, "reqId": reqID, "ok": ok, "code": code}
	b, _ := json.Marshal(rec)
	_, _ = f.Write(append(b, '\n'))
}

// Serve accepts connections until ctx is canceled or the listener fails.
func (s *Server) Serve(ctx context.Context, ln net.Listener) error {
	stopClose := context.AfterFunc(ctx, func() { _ = ln.Close() })
	defer stopClose()
	for {
		conn, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil || errors.Is(err, net.ErrClosed) {
				return nil
			}
			return err
		}
		go s.handleConn(ctx, conn)
	}
}

func (s *Server) handleConn(ctx context.Context, conn net.Conn) {
	defer conn.Close()
	_ = conn.SetReadDeadline(time.Now().Add(15 * time.Second))
	var req protocol.Request
	if err := protocol.ReadMessage(conn, &req); err != nil {
		if !errors.Is(err, io.EOF) {
			_ = conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
			_ = protocol.WriteMessage(conn, errorResponse("", protocol.CodeBadRequest, "read request: "+err.Error()))
		}
		return
	}
	if req.Op == protocol.OpRunStream {
		_ = conn.SetWriteDeadline(time.Now().Add(time.Duration(engine.MaxTimeoutMs)*time.Millisecond + 30*time.Second))
		s.handleStream(ctx, conn, &req)
		return
	}
	resp := s.dispatch(ctx, &req)
	code := ""
	if resp.Error != nil {
		code = resp.Error.Code
	}
	s.audit(req.Op, req.ReqID, resp.OK, code)
	_ = conn.SetWriteDeadline(time.Now().Add(60 * time.Second))
	_ = protocol.WriteMessage(conn, resp)
}

func (s *Server) dispatch(ctx context.Context, req *protocol.Request) protocol.Response {
	resp := protocol.Response{ReqID: req.ReqID}
	if strings.TrimSpace(req.Op) == "" {
		return errorResponse(req.ReqID, protocol.CodeInvalid, "op is required")
	}
	if s.Token != "" && subtle.ConstantTimeCompare([]byte(req.Token), []byte(s.Token)) != 1 {
		return errorResponse(req.ReqID, protocol.CodeUnauth, "invalid or missing token")
	}
	if s.Engine == nil {
		return errorResponse(req.ReqID, protocol.CodeInternal, "engine is not configured")
	}

	switch req.Op {
	case protocol.OpPing:
		return payloadResponse(resp, protocol.PingResult{Version: s.Version, Platform: runtime.GOOS, Protocol: protocol.Protocol, Capabilities: []string{"run", "diff", "commit", "kill", "volumes", "secrets", "network-allow", "streaming", "runtimes"}, Runtimes: engine.RuntimeAvailability()})
	case protocol.OpRun:
		var p protocol.RunPayload
		if err := decodePayload(req.Payload, &p); err != nil {
			return errorResponse(req.ReqID, protocol.CodeBadRequest, "decode RUN payload: "+err.Error())
		}
		res, err := s.Engine.Run(ctx, p)
		return engineResponse(resp, res, err)
	case protocol.OpDiff:
		var p protocol.SandboxPayload
		if err := decodePayload(req.Payload, &p); err != nil {
			return errorResponse(req.ReqID, protocol.CodeBadRequest, "decode GET_DIFF payload: "+err.Error())
		}
		res, err := s.Engine.Diff(ctx, p.SandboxID)
		return engineResponse(resp, res, err)
	case protocol.OpCommit:
		var p protocol.SandboxPayload
		if err := decodePayload(req.Payload, &p); err != nil {
			return errorResponse(req.ReqID, protocol.CodeBadRequest, "decode COMMIT payload: "+err.Error())
		}
		res, err := s.Engine.Commit(ctx, p.SandboxID)
		return engineResponse(resp, res, err)
	case protocol.OpKill:
		var p protocol.SandboxPayload
		if err := decodePayload(req.Payload, &p); err != nil {
			return errorResponse(req.ReqID, protocol.CodeBadRequest, "decode KILL payload: "+err.Error())
		}
		if err := s.Engine.Kill(ctx, p.SandboxID); err != nil {
			e := engine.AsError(err)
			return errorResponse(req.ReqID, e.Code, e.Message)
		}
		return payloadResponse(resp, protocol.KillResult{SandboxID: p.SandboxID, Killed: true})
	default:
		return errorResponse(req.ReqID, protocol.CodeInvalid, fmt.Sprintf("unknown op %q", req.Op))
	}
}

func (s *Server) handleStream(ctx context.Context, conn net.Conn, req *protocol.Request) {
	var p protocol.RunPayload
	if err := decodePayload(req.Payload, &p); err != nil {
		_ = protocol.WriteMessage(conn, errorResponse(req.ReqID, protocol.CodeBadRequest, "decode RUN_STREAM payload: "+err.Error()))
		return
	}
	if s.Token != "" && subtle.ConstantTimeCompare([]byte(req.Token), []byte(s.Token)) != 1 {
		_ = protocol.WriteMessage(conn, errorResponse(req.ReqID, protocol.CodeUnauth, "invalid or missing token"))
		return
	}
	if s.Engine == nil {
		_ = protocol.WriteMessage(conn, errorResponse(req.ReqID, protocol.CodeInternal, "engine is not configured"))
		return
	}
	onChunk := func(stream, data string) {
		_ = protocol.WriteMessage(conn, protocol.Response{ReqID: req.ReqID, OK: true, Payload: mustMarshal(map[string]string{"type": stream, "data": data})})
	}
	res, err := s.Engine.RunStream(ctx, p, onChunk)
	if err != nil {
		e := engine.AsError(err)
		s.audit(protocol.OpRunStream, req.ReqID, false, e.Code)
		_ = protocol.WriteMessage(conn, errorResponse(req.ReqID, e.Code, e.Message))
		return
	}
	// Send done frame.
	_ = conn.SetWriteDeadline(time.Now().Add(30 * time.Second))
	done := map[string]any{
		"type":       "done",
		"exitCode":   res.ExitCode,
		"sandboxId":  res.SandboxID,
		"durationMs": res.DurationMs,
		"timedOut":   res.TimedOut,
		"truncated":  res.Truncated,
		"warmHit":    res.WarmHit,
		"warnings":   res.Warnings,
		"fileDiffs":  res.FileDiffs,
	}
	_ = protocol.WriteMessage(conn, protocol.Response{ReqID: req.ReqID, OK: true, Payload: mustMarshal(done)})
	s.audit(protocol.OpRunStream, req.ReqID, true, "")
}

func mustMarshal(v any) json.RawMessage {
	b, _ := json.Marshal(v)
	return b
}

func decodePayload(raw json.RawMessage, v any) error {
	if len(raw) == 0 {
		return errors.New("payload is required")
	}
	return json.Unmarshal(raw, v)
}

func engineResponse(resp protocol.Response, payload any, err error) protocol.Response {
	if err != nil {
		e := engine.AsError(err)
		resp.OK = false
		resp.Error = &protocol.ErrorBody{Code: e.Code, Message: e.Message}
		return resp
	}
	return payloadResponse(resp, payload)
}

func payloadResponse(resp protocol.Response, payload any) protocol.Response {
	raw, err := json.Marshal(payload)
	if err != nil {
		resp.OK = false
		resp.Error = &protocol.ErrorBody{Code: protocol.CodeInternal, Message: "encode response: " + err.Error()}
		return resp
	}
	resp.OK = true
	resp.Payload = raw
	resp.Error = nil
	return resp
}

func errorResponse(reqID, code, message string) protocol.Response {
	return protocol.Response{
		ReqID: reqID,
		OK:    false,
		Error: &protocol.ErrorBody{Code: code, Message: message},
	}
}

// Listen opens a Unix socket, a loopback TCP listener, or both through the endpoint syntax.
// Supported forms: unix:///path, /path, tcp://127.0.0.1:7522, 127.0.0.1:7522.
func Listen(endpoint string) (net.Listener, func(), error) {
	endpoint = strings.TrimSpace(endpoint)
	if endpoint == "" {
		return nil, nil, errors.New("listen endpoint is empty")
	}
	switch {
	case strings.HasPrefix(endpoint, "unix://"):
		return listenUnix(strings.TrimPrefix(endpoint, "unix://"))
	case strings.HasPrefix(endpoint, "/"):
		return listenUnix(endpoint)
	case strings.HasPrefix(endpoint, "tcp://"):
		return listenTCP(strings.TrimPrefix(endpoint, "tcp://"))
	default:
		return listenTCP(endpoint)
	}
}

func listenTCP(addr string) (net.Listener, func(), error) {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, nil, fmt.Errorf("invalid TCP listen address %q: %w", addr, err)
	}
	if host != "localhost" {
		ip := net.ParseIP(host)
		if ip == nil || !ip.IsLoopback() {
			return nil, nil, fmt.Errorf("TCP endpoint must bind to loopback; got %q", host)
		}
	}
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return nil, nil, err
	}
	return ln, func() {}, nil
}

func listenUnix(path string) (net.Listener, func(), error) {
	if path == "" {
		return nil, nil, errors.New("unix socket path is empty")
	}
	if dir := filepath.Dir(path); dir != "." && dir != "" {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return nil, nil, fmt.Errorf("create socket directory: %w", err)
		}
	}
	if info, err := os.Lstat(path); err == nil {
		if info.Mode()&os.ModeSocket == 0 {
			return nil, nil, fmt.Errorf("refusing to remove non-socket path %q", path)
		}
		conn, dialErr := net.DialTimeout("unix", path, 200*time.Millisecond)
		if dialErr == nil {
			_ = conn.Close()
			return nil, nil, fmt.Errorf("another sandboxd is already listening on %s", path)
		}
		if err := os.Remove(path); err != nil {
			return nil, nil, fmt.Errorf("remove stale socket: %w", err)
		}
	} else if !os.IsNotExist(err) {
		return nil, nil, err
	}
	ln, err := net.Listen("unix", path)
	if err != nil {
		return nil, nil, err
	}
	if err := os.Chmod(path, 0o600); err != nil {
		_ = ln.Close()
		_ = os.Remove(path)
		return nil, nil, fmt.Errorf("chmod socket: %w", err)
	}
	cleanup := func() {
		_ = ln.Close()
		_ = os.Remove(path)
	}
	return ln, cleanup, nil
}
