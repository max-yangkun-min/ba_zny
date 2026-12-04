package socketiogateway

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/gorilla/websocket"
	"github.com/redis/go-redis/v9"
	"sync/atomic"
	"testing"
)

// The worker can accept an operation before a reused connection loses its
// response. Recover begin only; call and result may already have effects.
func TestBeginRecoversLostResponseWithoutReplayingOtherOperations(t *testing.T) {
	for _, c := range []struct {
		op, fault       string
		reused, recover bool
	}{
		{"begin", "reset", true, true}, {"begin", "eof", true, true},
		{"begin", "partial", true, false}, {"begin", "status", true, false},
		{"begin", "reset", false, false}, {"call", "reset", true, false}, {"result", "reset", true, false},
	} {
		name := c.op + "-" + c.fault
		if !c.reused {
			name += "-fresh"
		}
		t.Run(name, func(t *testing.T) {
			var attempts, executions atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/api/internal/socket/heartbeat" {
					_, _ = w.Write([]byte(`{}`))
					return
				}
				var body map[string]any
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Error(err)
				}
				if body["request_id"] != "operation-one" {
					t.Error("request ID changed")
				}
				if attempts.Add(1) == 1 {
					executions.Add(1)
					if c.fault == "status" {
						w.WriteHeader(503)
						return
					}
					if c.fault == "partial" {
						_, _ = w.Write([]byte(`{"accepted":`))
						w.(http.Flusher).Flush()
					}
					conn, _, err := w.(http.Hijacker).Hijack()
					if err != nil {
						t.Error(err)
						return
					}
					if c.fault == "reset" {
						_ = conn.(*net.TCPConn).SetLinger(0)
					}
					_ = conn.Close()
					return
				}
				if r.Header.Get("Idempotency-Key") != "operation-one" {
					t.Error("missing idempotency key")
				}
				_, _ = w.Write([]byte(`{"accepted":true}`))
			}))
			defer server.Close()
			client := &http.Client{Transport: &http.Transport{MaxIdleConnsPerHost: 1}}
			defer client.CloseIdleConnections()
			g := &Gateway{http: client}
			if c.reused {
				var warm map[string]any
				if err := g.call(context.Background(), server.URL, "heartbeat", map[string]any{}, &warm); err != nil {
					t.Fatal(err)
				}
			}
			var accepted map[string]any
			err := g.call(context.Background(), server.URL, c.op, map[string]any{"request_id": "operation-one"}, &accepted)
			if c.recover {
				if err != nil || accepted["accepted"] != true || attempts.Load() != 2 {
					t.Fatalf("recovery: accepted=%v attempts=%d error=%v", accepted, attempts.Load(), err)
				}
			} else if err == nil || attempts.Load() != 1 {
				t.Fatalf("unsafe replay: attempts=%d error=%v", attempts.Load(), err)
			}
			if executions.Load() != 1 {
				t.Fatalf("executed %d times", executions.Load())
			}
		})
	}
}

func TestPublicSubscriptionACKAfterBeginResponseLoss(t *testing.T) {
	var begins atomic.Int32
	worker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/internal/socket/heartbeat":
			_, _ = w.Write([]byte(`{"generation":"worker"}`))
		case "/api/internal/socket/begin":
			if begins.Add(1) == 1 {
				conn, _, err := w.(http.Hijacker).Hijack()
				if err != nil {
					t.Error(err)
					return
				}
				_ = conn.(*net.TCPConn).SetLinger(0)
				_ = conn.Close()
				return
			}
			_, _ = w.Write([]byte(`{"generation":"worker"}`))
		default:
			_ = json.NewEncoder(w).Encode(encode([]any{map[string]any{"ok": true, "session_id": "session", "is_running": false}}))
		}
	}))
	defer worker.Close()
	mini := miniredis.RunT(t)
	g, err := New(context.Background(), &redis.Options{Addr: mini.Addr()}, []string{worker.URL}, nil,
		func(context.Context, *http.Request) (Identity, error) { return Identity{UserID: "owner"}, nil }, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer g.Close()
	// Prime the HTTP connection to exercise Transport's same-worker retry.
	var heartbeat map[string]any
	if err := g.call(context.Background(), worker.URL, "heartbeat", map[string]any{}, &heartbeat); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(g.Handler())
	defer server.Close()
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http")+"/socket.io/?EIO=4&transport=websocket", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	if _, _, err = conn.ReadMessage(); err != nil {
		t.Fatal(err)
	}
	if err = conn.WriteMessage(websocket.TextMessage, []byte(`40{}`)); err != nil {
		t.Fatal(err)
	}
	if _, _, err = conn.ReadMessage(); err != nil {
		t.Fatal(err)
	}
	if err = conn.WriteMessage(websocket.TextMessage, []byte(`421["session:subscribe",{"session_id":"session"}]`)); err != nil {
		t.Fatal(err)
	}
	_, frame, err := conn.ReadMessage()
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(string(frame), "431[") {
		t.Fatalf("unexpected ACK %s", frame)
	}
	var values []map[string]any
	if err := json.Unmarshal(frame[3:], &values); err != nil {
		t.Fatal(err)
	}
	if len(values) != 1 || values[0]["ok"] != true || values[0]["session_id"] != "session" || begins.Load() != 2 {
		t.Fatalf("ACK %s, begins %d", frame, begins.Load())
	}
}
