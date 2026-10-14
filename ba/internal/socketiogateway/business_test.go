package socketiogateway

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/gorilla/websocket"
	"github.com/redis/go-redis/v9"
)

func TestGoBusinessEventBypassesRetiredPythonOwnerAndPreservesSocketIdentity(t *testing.T) {
	worker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/internal/socket/connect":
			json.NewEncoder(w).Encode(map[string]any{"generation": "worker", "session": map[string]any{"user_id": "owner"}})
		case "/api/internal/socket/heartbeat", "/api/internal/socket/call":
			json.NewEncoder(w).Encode(map[string]any{})
		default:
			t.Errorf("unexpected Python business call %s", r.URL.Path)
			w.WriteHeader(500)
		}
	}))
	defer worker.Close()
	dead := httptest.NewServer(http.NotFoundHandler())
	dead.Close()
	mini := miniredis.RunT(t)
	var authCalls atomic.Int32
	var licenseCalls atomic.Int32
	g, e := New(context.Background(), &redis.Options{Addr: mini.Addr()}, []string{dead.URL, worker.URL}, nil, func(_ context.Context, r *http.Request) (Identity, error) {
		authCalls.Add(1)
		if r.Header.Get("Authorization") != "Bearer verified" {
			t.Errorf("credential changed: %s", r.Header.Get("Authorization"))
		}
		return Identity{UserID: "owner", Token: "verified"}, nil
	}, nil)
	if e != nil {
		t.Fatal(e)
	}
	defer g.Close()
	g.route = func(context.Context, string) (string, error) {
		return "", errors.New("retired Python owner must not be consulted")
	}
	origins := make(chan string, 1)
	g.ConfigureBusiness(map[string]BusinessHandler{"chat:queue:list": func(_ context.Context, id Identity, args []any) (any, error) {
		origins <- id.SocketID
		if id.SocketID == "" {
			t.Error("missing verified connection identity")
		}
		if id.UserID != "owner" {
			t.Error("unverified identity")
		}

		licenseCalls.Add(1)
		if id.Token != "verified" {
			t.Error("license credential changed")
		}
		return map[string]any{"status": "ok", "session_id": "s1", "revision": 7}, nil
	}})
	server := httptest.NewServer(g.Handler())
	defer server.Close()
	conn, _, e := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http")+"/socket.io/?EIO=4&transport=websocket", nil)
	if e != nil {
		t.Fatal(e)
	}
	defer conn.Close()
	conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	if _, _, e = conn.ReadMessage(); e != nil {
		t.Fatal(e)
	}
	if e = conn.WriteMessage(websocket.TextMessage, []byte(`40{"token":"verified"}`)); e != nil {
		t.Fatal(e)
	}
	if _, _, e = conn.ReadMessage(); e != nil {
		t.Fatal(e)
	}
	if e = conn.WriteMessage(websocket.TextMessage, []byte(`421["chat:queue:list",{"session_id":"s1","user_id":"forged"}]`)); e != nil {
		t.Fatal(e)
	}
	_, frame, e := conn.ReadMessage()
	if e != nil {
		t.Fatal(e)
	}
	if !strings.HasPrefix(string(frame), "431[") || !strings.Contains(string(frame), `"revision":7`) {
		t.Fatalf("unexpected ACK %s", frame)
	}
	if authCalls.Load() != 1 || licenseCalls.Load() != 1 {
		t.Fatalf("event changed identity or skipped license: auth=%d license=%d", authCalls.Load(), licenseCalls.Load())
	}
	origin := <-origins
	other, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http")+"/socket.io/?EIO=4&transport=websocket", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	other.SetReadDeadline(time.Now().Add(3 * time.Second))
	other.ReadMessage()
	other.WriteMessage(websocket.TextMessage, []byte(`40{"token":"verified"}`))
	if _, _, err = other.ReadMessage(); err != nil {
		t.Fatal(err)
	}
	g.mu.RLock()
	for _, peer := range g.peers {
		peer.socket.Join("fixture-barrier")
	}
	g.mu.RUnlock()
	if err = g.EmitRoom(context.Background(), "system:error", origin, map[string]any{"session_id": "s1", "client_request_id": "rejected"}); err != nil {
		t.Fatal(err)
	}
	if err = g.EmitRoom(context.Background(), "fixture:barrier", "fixture-barrier", nil); err != nil {
		t.Fatal(err)
	}
	if _, frame, err := conn.ReadMessage(); err != nil || !strings.Contains(string(frame), "system:error") {
		t.Fatalf("origin did not receive rejection: %s %v", frame, err)
	}
	// The ordered relay barrier proves the other connection did not get the
	// rejection; no timing-based negative assertion is needed.
	if _, frame, err := other.ReadMessage(); err != nil || !strings.Contains(string(frame), "fixture:barrier") {
		t.Fatalf("unrelated connection received rejection: %s %v", frame, err)
	}

}
