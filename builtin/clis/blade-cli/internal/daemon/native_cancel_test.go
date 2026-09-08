package daemon

import (
	"context"
	"io"
	"sync"
	"testing"
	"time"
)

type enteredPipeWriter struct {
	io.WriteCloser
	entered chan struct{}
	once    sync.Once
}

func (w *enteredPipeWriter) Write(data []byte) (int, error) {
	w.once.Do(func() { close(w.entered) })
	return w.WriteCloser.Write(data)
}

func TestNativeCancellationCanInterruptBlockedProtocolWrite(t *testing.T) {
	for _, kind := range []string{"cli", "codex"} {
		t.Run(kind, func(t *testing.T) {
			reader, writer := io.Pipe()
			defer reader.Close()
			pipe := &enteredPipeWriter{WriteCloser: writer, entered: make(chan struct{})}
			done := make(chan error, 1)
			var cancel func(context.Context) error
			if kind == "cli" {
				session := &cliNativeSession{stdin: pipe}
				cancel = session.CancelAndWait
				go func() { done <- session.writeJSON(map[string]any{"message": "blocked"}) }()
			} else {
				session := &nativeCodexSession{stdin: pipe, pending: make(map[int]chan nativeCodexResponse)}
				cancel = (&codexNativeSession{session: session}).CancelAndWait
				go func() { _, err := session.request("blocked", map[string]any{}); done <- err }()
			}
			select {
			case <-pipe.entered:
			case <-time.After(time.Second):
				t.Fatal("protocol write did not start")
			}
			ctx, stop := context.WithTimeout(context.Background(), time.Second)
			defer stop()
			if err := cancel(ctx); err != nil {
				t.Fatal(err)
			}
			select {
			case <-done:
			case <-ctx.Done():
				t.Fatal("cancel could not interrupt write")
			}
		})
	}
}
