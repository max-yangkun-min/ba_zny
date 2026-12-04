package socketiogateway

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func TestFirstPythonEventsShareWorkerEvenWhenBindingResponseIsLost(t *testing.T) {
	for _, loseResponse := range []bool{false, true} {
		name := "acknowledged"
		if loseResponse {
			name = "response-lost"
		}
		t.Run(name, func(t *testing.T) {
			first, release := make(chan struct{}), make(chan struct{})
			disconnected := make(chan struct{}, 1)
			var requests atomic.Int32
			worker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var body struct {
					Event      string
					Generation string
					Identity   *pythonIdentity
				}
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Error(err)
				}
				if body.Event == "disconnect" {
					disconnected <- struct{}{}
					_, _ = w.Write([]byte(`{"generation":"worker"}`))
					return
				}
				n := requests.Add(1)
				if n == 1 || (n == 2 && loseResponse) {
					if body.Identity == nil || body.Identity.AuthToken != "verified" || body.Identity.UserID != "owner" {
						t.Error("missing verified identity at lazy bind")
					}
				} else if body.Generation != "worker" || body.Identity != nil {
					t.Error("bound call did not reuse the worker generation")
				}
				if n == 1 {
					close(first)
					<-release
					if loseResponse {
						conn, _, err := w.(http.Hijacker).Hijack()
						if err != nil {
							t.Error(err)
							return
						}
						_ = conn.Close()
						return
					}
				}
				_ = json.NewEncoder(w).Encode(businessResponse{Generation: "worker", Result: encode([]any{})})
			}))
			defer worker.Close()
			other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				t.Errorf("operation moved to different worker: %s", r.URL.Path)
				w.WriteHeader(500)
			}))
			defer other.Close()
			g, cache := handshakeGateway(t, worker.URL, other.URL)
			conn, _ := openHandshake(t, g)
			_, frame, err := conn.ReadMessage()
			var connected struct{ SID string }
			if err != nil || len(frame) < 2 || json.Unmarshal(frame[2:], &connected) != nil || connected.SID == "" {
				t.Fatalf("CONNECT: %s (%v)", frame, err)
			}
			g.mu.RLock()
			p := g.peers[connected.SID]
			g.mu.RUnlock()
			if p == nil {
				t.Fatal("missing peer")
			}
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			call := func(op, event string) error {
				_, _, err := g.callBusiness(ctx, p, op, map[string]any{"sid": connected.SID, "event": event})
				return err
			}
			started := make(chan error, 1)
			go func() { started <- call("begin", "asr:start") }()
			select {
			case <-first:
			case <-ctx.Done():
				close(release)
				t.Fatal("first request did not reach worker")
			}
			audio := make(chan error, 1)
			go func() { audio <- call("call", "asr:audio") }()
			// A heartbeat during the first bind must leave the sid alive.
			g.renewPeers()
			if p.ctx.Err() != nil {
				t.Error("heartbeat closed a binding peer")
			}
			close(release)
			if err := <-started; (err != nil) != loseResponse {
				t.Fatalf("start result: %v", err)
			}
			if err := <-audio; err != nil {
				t.Fatal(err)
			}
			if err := call("begin", "asr:stop"); err != nil {
				t.Fatal(err)
			}
			if err := conn.Close(); err != nil {
				t.Fatal(err)
			}
			select {
			case <-disconnected:
				if cache.Exists(prefix + "sid:" + connected.SID) {
					t.Fatal("worker cleanup preceded lease removal")
				}
			case <-ctx.Done():
				t.Fatal("worker did not receive disconnect")
			}
		})
	}
}
