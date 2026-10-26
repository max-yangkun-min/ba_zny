package tunchannel

import (
	"io"
	"testing"
	"time"
)

func TestDeliverAndRead(t *testing.T) {
	sent := make(chan []byte, 4)
	c := New(WebSocketAddr, WebSocketAddr, func(p []byte) error {
		sent <- append([]byte(nil), p...)
		return nil
	}, func() {})

	if !c.Deliver([]byte("hello")) {
		t.Fatalf("deliver rejected")
	}
	buf := make([]byte, 3)
	if _, err := io.ReadFull(c, buf); err != nil {
		t.Fatalf("read: %v", err)
	}
	if string(buf) != "hel" {
		t.Fatalf("short read should split the frame, got %q", buf)
	}
	rest := make([]byte, 2)
	if _, err := io.ReadFull(c, rest); err != nil {
		t.Fatalf("read rest: %v", err)
	}
	if string(rest) != "lo" {
		t.Fatalf("remainder not preserved: %q", rest)
	}

	if _, err := c.Write([]byte("out")); err != nil {
		t.Fatalf("write: %v", err)
	}
	select {
	case got := <-sent:
		if string(got) != "out" {
			t.Fatalf("send got %q", got)
		}
	case <-time.After(time.Second):
		t.Fatalf("write did not reach the transport")
	}
}

func TestCloseStopsReadAndWrite(t *testing.T) {
	c := New(WebSocketAddr, WebSocketAddr, func([]byte) error { return nil }, func() {})
	_ = c.Close()
	if _, err := c.Write([]byte("x")); err == nil {
		t.Fatalf("write after close should fail")
	}
	if _, err := c.Read(make([]byte, 1)); err == nil {
		t.Fatalf("read after close should fail")
	}
	if c.Deliver([]byte("late")) {
		t.Fatalf("deliver after close must be rejected")
	}
}

func TestBackpressureDropsConnection(t *testing.T) {
	closed := make(chan struct{}, 1)
	c := New(WebSocketAddr, WebSocketAddr, func([]byte) error { return nil }, func() {
		closed <- struct{}{}
	})
	// Never read: the buffer must eventually refuse instead of growing forever
	// or corrupting the stream.
	for i := 0; i < 200; i++ {
		if !c.Deliver([]byte("x")) {
			select {
			case <-closed:
			default:
				t.Fatalf("buffer overflow must close the connection")
			}
			return
		}
	}
	t.Fatalf("expected the buffer to overflow")
}
