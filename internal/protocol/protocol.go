// Package protocol defines the framed JSON IPC contract between sandboxd and SDK clients.
package protocol

import (
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
)

const (
	Version         = "0.2.0"
	Protocol        = "sandbox-engine/1"
	MaxFrameBytes   = 16 << 20
	OpRun           = "RUN"
	OpRunStream     = "RUN_STREAM"
	OpDiff          = "GET_DIFF"
	OpCommit        = "COMMIT"
	OpKill          = "KILL"
	OpPing          = "PING"
	CodeInvalid     = "INVALID_REQUEST"
	CodeNotFound    = "NOT_FOUND"
	CodeUnsupported = "UNSUPPORTED"
	CodeSetup       = "SANDBOX_SETUP"
	CodeIO          = "IO_ERROR"
	CodeInternal    = "INTERNAL"
	CodeUnauth      = "UNAUTHORIZED"
	CodeBadRequest  = "BAD_REQUEST"
	CodeConflict    = "CONFLICT"
)

// Request is one framed IPC call. One connection carries exactly one request and one response.
type Request struct {
	ReqID   string          `json:"reqId"`
	Op      string          `json:"op"`
	Payload json.RawMessage `json:"payload,omitempty"`
	Token   string          `json:"token,omitempty"`
}

// Response is the framed reply. OK=false carries Error and no Payload.
type Response struct {
	ReqID   string          `json:"reqId"`
	OK      bool            `json:"ok"`
	Payload json.RawMessage `json:"payload,omitempty"`
	Error   *ErrorBody      `json:"error,omitempty"`
}

// ErrorBody is a stable machine-readable error code plus a human-readable message.
type ErrorBody struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// RunPayload starts or continues a sandbox run.
type RunPayload struct {
	SandboxID    string  `json:"sandboxId,omitempty"`
	Workspace    string  `json:"workspace,omitempty"`
	Code         string  `json:"code"`
	Runtime      string  `json:"runtime,omitempty"`
	CWD          string  `json:"cwd,omitempty"`
	TimeoutMs    int     `json:"timeoutMs,omitempty"`
	MaxMemoryMiB int     `json:"maxMemoryMiB,omitempty"`
	MaxCPUCores  float64 `json:"maxCpuCores,omitempty"`
	// Env adds extra environment variables on top of the sandbox's clean base env.
	// Keys must be valid POSIX env var names; values are passed through verbatim.
	Env map[string]string `json:"env,omitempty"`
	// Volumes mounts host directories into the sandbox.
	Volumes []Volume `json:"volumes,omitempty"`
	// Secrets lists secret names to inject from the daemon's secrets provider.
	Secrets []string `json:"secrets,omitempty"`
	// NetworkAllow lists host:port patterns the sandbox may reach. Empty means deny all.
	NetworkAllow []string `json:"networkAllow,omitempty"`
	// Stream requests streaming output instead of buffered.
	Stream bool `json:"stream,omitempty"`
}

// Volume mounts a host directory into the sandbox.
type Volume struct {
	HostPath    string `json:"hostPath"`
	SandboxPath string `json:"sandboxPath"`
	ReadOnly    bool   `json:"readOnly,omitempty"`
}

// SandboxPayload addresses an existing sandbox for GET_DIFF, COMMIT, and KILL.
type SandboxPayload struct {
	SandboxID string `json:"sandboxId"`
}

// FileDiff describes one changed entry inside a sandbox.
// Change is "added", "modified", or "deleted".
// Kind is "file", "symlink", or "directory".
type FileDiff struct {
	Path           string `json:"path"`
	Change         string `json:"change"`
	Kind           string `json:"kind"`
	Mode           string `json:"mode,omitempty"`
	Size           int64  `json:"size,omitempty"`
	Target         string `json:"target,omitempty"`
	Content        string `json:"content,omitempty"`
	ContentBase64  string `json:"contentBase64,omitempty"`
	ContentOmitted bool   `json:"contentOmitted,omitempty"`
}

// RunResult is returned by RUN.
type RunResult struct {
	SandboxID  string     `json:"sandboxId"`
	Stdout     string     `json:"stdout"`
	Stderr     string     `json:"stderr"`
	ExitCode   int        `json:"exitCode"`
	DurationMs float64    `json:"durationMs"`
	TimedOut   bool       `json:"timedOut"`
	Truncated  bool       `json:"truncated"`
	WarmHit    bool       `json:"warmHit"`
	Warnings   []string   `json:"warnings,omitempty"`
	FileDiffs  []FileDiff `json:"fileDiffs"`
}

// DiffResult is returned by GET_DIFF and COMMIT.
type DiffResult struct {
	SandboxID string     `json:"sandboxId"`
	Files     []FileDiff `json:"files"`
}

// KillResult is returned by KILL.
type KillResult struct {
	SandboxID string `json:"sandboxId"`
	Killed    bool   `json:"killed"`
}

// RuntimeInfo reports whether one built-in runtime executable is available.
type RuntimeInfo struct {
	Name      string `json:"name"`
	Available bool   `json:"available"`
}

// PingResult is returned by PING.
type PingResult struct {
	Version      string        `json:"version"`
	Platform     string        `json:"platform"`
	Protocol     string        `json:"protocol"`
	Capabilities []string      `json:"capabilities,omitempty"`
	Runtimes     []RuntimeInfo `json:"runtimes,omitempty"`
}

// WriteMessage writes a length-prefixed JSON frame.
func WriteMessage(w io.Writer, v any) error {
	body, err := json.Marshal(v)
	if err != nil {
		return fmt.Errorf("marshal frame: %w", err)
	}
	if len(body) > MaxFrameBytes {
		return fmt.Errorf("frame of %d bytes exceeds limit %d", len(body), MaxFrameBytes)
	}
	var header [4]byte
	binary.BigEndian.PutUint32(header[:], uint32(len(body)))
	if _, err := w.Write(header[:]); err != nil {
		return err
	}
	_, err = w.Write(body)
	return err
}

// ReadMessage reads one length-prefixed JSON frame.
func ReadMessage(r io.Reader, v any) error {
	var header [4]byte
	if _, err := io.ReadFull(r, header[:]); err != nil {
		return err
	}
	n := binary.BigEndian.Uint32(header[:])
	if n == 0 || n > MaxFrameBytes {
		return fmt.Errorf("invalid frame length %d", n)
	}
	body := make([]byte, n)
	if _, err := io.ReadFull(r, body); err != nil {
		return err
	}
	return json.Unmarshal(body, v)
}
