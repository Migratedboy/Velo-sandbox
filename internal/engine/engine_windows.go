//go:build windows

package engine

import (
	"context"

	"sandboxengine/internal/protocol"
)

const windowsWSL2Hint = "native Windows execution is disabled: run `sandboxd.exe serve --listen tcp://127.0.0.1:7522 --token <secret>` to launch the Linux daemon in WSL2, then point the SDK at tcp://127.0.0.1:7522"

// windowsEngine is a stub. The real Windows path is the Linux engine inside WSL2.
type windowsEngine struct{}

func newPlatformEngine(opts Options) (Engine, error) {
	return &windowsEngine{}, nil
}

func (e *windowsEngine) Run(ctx context.Context, payload protocol.RunPayload) (protocol.RunResult, error) {
	return protocol.RunResult{}, NewError(protocol.CodeUnsupported, "%s", windowsWSL2Hint)
}

func (e *windowsEngine) RunStream(ctx context.Context, payload protocol.RunPayload, onChunk func(stream, data string)) (protocol.RunResult, error) {
	return protocol.RunResult{}, NewError(protocol.CodeUnsupported, "%s", windowsWSL2Hint)
}

func (e *windowsEngine) Diff(ctx context.Context, sandboxID string) (protocol.DiffResult, error) {
	return protocol.DiffResult{}, NewError(protocol.CodeUnsupported, "%s", windowsWSL2Hint)
}

func (e *windowsEngine) Commit(ctx context.Context, sandboxID string) (protocol.DiffResult, error) {
	return protocol.DiffResult{}, NewError(protocol.CodeUnsupported, "%s", windowsWSL2Hint)
}

func (e *windowsEngine) Kill(ctx context.Context, sandboxID string) error {
	return nil
}

func (e *windowsEngine) Close() error { return nil }
