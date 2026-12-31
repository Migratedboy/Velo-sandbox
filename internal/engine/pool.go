package engine

import (
	"context"
	"io"
	"os/exec"
	"strings"
	"sync"
	"time"

	"sandboxengine/internal/protocol"
)

// warmWorker is one started runtime process that reads its program from stdin.
type warmWorker struct {
	cmd         *exec.Cmd
	stdin       io.WriteCloser
	stdout      *limitedBuffer
	stderr      *limitedBuffer
	done        chan struct{}
	waitErr     error
	cleanup     func()
	cleanupOnce sync.Once
	warnings    []string
}

func newWarmWorker(cmd *exec.Cmd, cleanup func(), warnings []string) (*warmWorker, error) {
	if cleanup == nil {
		cleanup = func() {}
	}
	w := &warmWorker{
		cmd:      cmd,
		stdout:   newLimitedBuffer(MaxOutputBytes),
		stderr:   newLimitedBuffer(MaxOutputBytes),
		done:     make(chan struct{}),
		cleanup:  cleanup,
		warnings: append([]string(nil), warnings...),
	}
	cmd.Stdout = w.stdout
	cmd.Stderr = w.stderr
	stdin, err := cmd.StdinPipe()
	if err != nil {
		cleanup()
		return nil, err
	}
	w.stdin = stdin
	if err := cmd.Start(); err != nil {
		cleanup()
		return nil, err
	}
	go func() {
		w.waitErr = cmd.Wait()
		close(w.done)
	}()
	return w, nil
}

func (w *warmWorker) finish() {
	w.cleanupOnce.Do(w.cleanup)
}

// exited reports whether the worker has already stopped and removes its resources.
func (w *warmWorker) exited() bool {
	select {
	case <-w.done:
		w.finish()
		return true
	default:
		return false
	}
}

// killAndWait kills the worker process group and waits for it to be reaped.
func (w *warmWorker) killAndWait() {
	killWorkerGroup(w.cmd)
	<-w.done
	w.finish()
}

type workerOutcome struct {
	stdout    string
	stderr    string
	exitCode  int
	timedOut  bool
	truncated bool
	err       error
}

func runWarmWorker(ctx context.Context, w *warmWorker, code string, timeout time.Duration, onChunk func(stream, data string)) workerOutcome {
	writeDone := make(chan error, 1)
	go func() {
		_, err := io.WriteString(w.stdin, code)
		if closeErr := w.stdin.Close(); err == nil {
			err = closeErr
		}
		writeDone <- err
	}()

	timer := time.NewTimer(timeout)
	defer timer.Stop()

	// Streaming: poll buffers and emit chunks.
	var streamDone chan struct{}
	if onChunk != nil {
		streamDone = make(chan struct{})
		go func() {
			defer close(streamDone)
			lastOut, lastErr := 0, 0
			for {
				select {
				case <-w.done:
					// final flush
					if s := w.stdout.String(); len(s) > lastOut {
						onChunk("stdout", s[lastOut:])
					}
					if s := w.stderr.String(); len(s) > lastErr {
						onChunk("stderr", s[lastErr:])
					}
					return
				case <-time.After(10 * time.Millisecond):
				}
				if s := w.stdout.String(); len(s) > lastOut {
					onChunk("stdout", s[lastOut:])
					lastOut = len(s)
				}
				if s := w.stderr.String(); len(s) > lastErr {
					onChunk("stderr", s[lastErr:])
					lastErr = len(s)
				}
			}
		}()
	}

	timedOut := false
	canceled := false
	select {
	case <-w.done:
	case <-timer.C:
		timedOut = true
		killWorkerGroup(w.cmd)
		<-w.done
	case <-ctx.Done():
		canceled = true
		killWorkerGroup(w.cmd)
		<-w.done
	}

	select {
	case <-writeDone:
	case <-time.After(2 * time.Second):
	}
	if streamDone != nil {
		select {
		case <-streamDone:
		case <-time.After(2 * time.Second):
		}
	}
	w.finish()

	out := workerOutcome{
		stdout:    w.stdout.String(),
		stderr:    w.stderr.String(),
		exitCode:  decodeExit(w.waitErr),
		timedOut:  timedOut,
		truncated: w.stdout.Truncated() || w.stderr.Truncated(),
	}
	if timedOut {
		out.exitCode = 124
	}
	if canceled {
		out.exitCode = 130
	}
	if out.exitCode == 126 && strings.Contains(out.stderr, "sandbox setup error:") {
		out.err = NewError(protocol.CodeSetup, "%s", setupErrorLine(out.stderr))
	}
	return out
}

func setupErrorLine(stderr string) string {
	for _, line := range strings.Split(stderr, "\n") {
		if i := strings.Index(line, "sandbox setup error:"); i >= 0 {
			return strings.TrimSpace(line[i:])
		}
	}
	line := strings.TrimSpace(stderr)
	if len(line) > 500 {
		line = line[:500]
	}
	if line == "" {
		line = "sandbox setup error: helper exited before reporting a reason"
	}
	return line
}

// warmPool keeps pre-started runtime processes idle on stdin until a matching request arrives.
// Workers are fully initialized and consume no CPU while blocked in read(2).
type warmPool struct {
	ctx    context.Context
	cancel context.CancelFunc
	spawn  func(context.Context, string) (*warmWorker, error)
	size   int
	delay  time.Duration

	mu       sync.Mutex
	workers  map[string][]*warmWorker
	spawning map[string]int
	closed   bool
	wg       sync.WaitGroup
}

func newWarmPool(parent context.Context, size int, delay time.Duration, spawn func(context.Context, string) (*warmWorker, error)) *warmPool {
	ctx, cancel := context.WithCancel(parent)
	return &warmPool{
		ctx:      ctx,
		cancel:   cancel,
		spawn:    spawn,
		size:     size,
		delay:    delay,
		workers:  make(map[string][]*warmWorker),
		spawning: make(map[string]int),
	}
}

// Acquire returns a paused worker for key, or nil when the pool is empty.
func (p *warmPool) Acquire(key string) *warmWorker {
	for {
		p.mu.Lock()
		if p.closed {
			p.mu.Unlock()
			return nil
		}
		list := p.workers[key]
		if len(list) == 0 {
			p.mu.Unlock()
			return nil
		}
		w := list[len(list)-1]
		p.workers[key] = list[:len(list)-1]
		p.mu.Unlock()
		if w.exited() {
			continue
		}
		return w
	}
}

// Replenish starts background workers until the pool has size workers for key.
func (p *warmPool) Replenish(key string) {
	if p.size <= 0 {
		return
	}
	p.mu.Lock()
	if p.closed || p.ctx.Err() != nil {
		p.mu.Unlock()
		return
	}
	need := p.size - len(p.workers[key]) - p.spawning[key]
	if need <= 0 {
		p.mu.Unlock()
		return
	}
	p.spawning[key] += need
	p.wg.Add(need)
	p.mu.Unlock()

	for i := 0; i < need; i++ {
		go p.fill(key)
	}
}

func (p *warmPool) fill(key string) {
	defer p.wg.Done()

	w, err := p.spawn(p.ctx, key)
	p.mu.Lock()
	p.spawning[key]--
	p.mu.Unlock()
	if err != nil || w == nil {
		return
	}

	timer := time.NewTimer(p.delay)
	select {
	case <-timer.C:
	case <-w.done:
		timer.Stop()
		w.finish()
		return
	case <-p.ctx.Done():
		timer.Stop()
		w.discard()
		return
	}

	if w.exited() {
		return
	}

	p.mu.Lock()
	if p.closed || p.ctx.Err() != nil {
		p.mu.Unlock()
		w.discard()
		return
	}
	p.workers[key] = append(p.workers[key], w)
	p.mu.Unlock()
}

func (w *warmWorker) discard() {
	w.killAndWait()
}

// Close kills all idle and in-flight pool workers and waits for spawn goroutines.
func (p *warmPool) Close() {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		p.wg.Wait()
		return
	}
	p.closed = true
	p.cancel()
	var idle []*warmWorker
	for _, list := range p.workers {
		idle = append(idle, list...)
	}
	p.workers = make(map[string][]*warmWorker)
	p.mu.Unlock()

	for _, w := range idle {
		w.killAndWait()
	}
	p.wg.Wait()
}
