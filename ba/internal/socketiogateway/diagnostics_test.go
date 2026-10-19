package socketiogateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/gorilla/websocket"
	"github.com/redis/go-redis/v9"
)

// Locked because the gateway logs from several goroutines at once.
type lockedBuffer struct {
	mu     sync.Mutex
	buffer bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buffer.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buffer.String()
}

func TestTransportCountersObserveBothDirections(t *testing.T) {
	counters := &transportCounters{}
	counters.observeInbound(120)
	counters.observeInbound(900)
	counters.observeCreated(10)
	counters.observeCreated(700)
	counters.observeFlushed(710)
	if counters.received.Load() != 2 || counters.receivedBytes.Load() != 1020 || counters.receivedLargest.Load() != 900 {
		t.Fatalf("inbound counters=%+v", counters)
	}
	if counters.created.Load() != 2 || counters.createdLargest.Load() != 700 || counters.flushed.Load() != 1 || counters.flushedBytes.Load() != 710 {
		t.Fatalf("outbound counters=%+v", counters)
	}
}

func TestCloseReasonSeparatesTransportTeardownCauses(t *testing.T) {
	for _, c := range []struct {
		name string
		err  error
		want string
	}{
		{"client-close", &websocket.CloseError{Code: websocket.CloseNormalClosure}, "close_code_1000"},
		{"too-big", &websocket.CloseError{Code: websocket.CloseMessageTooBig}, "close_code_1009"},
		{"write-failed", errors.New("websocket: close 1006 (abnormal closure): failed to get reader: use of closed network connection"), "write_failed"},
		{"reset", syscall.ECONNRESET, "connection_reset"},
		{"eof", errors.New("unexpected EOF"), "error"},
		{"nil", nil, "no_error"},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := closeReason(c.err); got != c.want {
				t.Fatalf("closeReason(%v)=%q want %q", c.err, got, c.want)
			}
		})
	}
}

// A disconnect must leave one line carrying the reason and the frame counters;
// without it a reset, a client close and a rejected oversized message look the
// same in production.
func TestSocketCloseIsLoggedWithReasonAndCounters(t *testing.T) {
	output := &lockedBuffer{}
	previous := log.Writer()
	log.SetOutput(output)
	t.Cleanup(func() { log.SetOutput(previous) })

	mini := miniredis.RunT(t)
	worker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/internal/socket/connect":
			_ = json.NewEncoder(w).Encode(map[string]any{"generation": "fixture", "session": map[string]any{}})
		case "/api/internal/socket/heartbeat":
			_ = json.NewEncoder(w).Encode(map[string]any{"generation": "fixture", "missing": []string{}})
		default:
			_ = json.NewEncoder(w).Encode(map[string]any{})
		}
	}))
	defer worker.Close()
	g, err := New(context.Background(), &redis.Options{Addr: mini.Addr()}, []string{worker.URL}, nil, func(context.Context, *http.Request) (Identity, error) {
		return Identity{UserID: "owner", Token: "fixture"}, nil
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer g.Close()
	server := httptest.NewServer(g.Handler())
	defer server.Close()
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http")+"/socket.io/?EIO=4&transport=websocket", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, _, err := conn.ReadMessage(); err != nil {
		t.Fatal(err)
	}
	if err := conn.WriteMessage(websocket.TextMessage, []byte(`40{"token":"fixture"}`)); err != nil {
		t.Fatal(err)
	}
	if _, _, err := conn.ReadMessage(); err != nil {
		t.Fatal(err)
	}
	g.mu.RLock()
	for _, p := range g.peers {
		p.join("fixture-owner")
	}
	g.mu.RUnlock()
	if err := g.EmitRoom(context.Background(), "turn:events", "fixture-owner", map[string]any{"session_id": "s1", "replayed": true, "blob": strings.Repeat("x", 300000)}); err != nil {
		t.Fatal(err)
	}
	if _, frame, err := conn.ReadMessage(); err != nil || len(frame) < 300000 {
		t.Fatalf("replay frame len=%d err=%v", len(frame), err)
	}
	if err := conn.WriteMessage(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, "bye")); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if strings.Contains(output.String(), "socket_closed") {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	line := output.String()
	for _, want := range []string{
		`socket_closed sid="`, `reason="`, `flushed_frames=`, `flushed_largest=`, `received_frames=`,
	} {
		if !strings.Contains(line, want) {
			t.Fatalf("missing %q in log output:\n%s", want, line)
		}
	}
	if !strings.Contains(line, "socket_large_frame") || !strings.Contains(line, "direction=\"outbound\"") {
		t.Fatalf("oversized frame not reported:\n%s", line)
	}
}
