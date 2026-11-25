package socketiogateway

import (
	"context"
	"encoding/json"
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
	if _, frame, err := other.ReadMessage(); err != nil || !strings.Contains(string(frame), "fixture:barrier") {
		t.Fatalf("unrelated connection received rejection: %s %v", frame, err)
	}

}

func TestUnitProfileChangeReachesDifferentAccountsAcrossGateways(t *testing.T) {
	worker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/internal/socket/connect" {
			var body struct {
				UserID string `json:"user_id"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			_ = json.NewEncoder(w).Encode(map[string]any{"generation": "worker", "session": map[string]any{"user_id": body.UserID}})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{})
	}))
	defer worker.Close()
	redisOptions := &redis.Options{Addr: miniredis.RunT(t).Addr()}
	connect := func(user string) (*Gateway, *websocket.Conn) {
		t.Helper()
		g, err := New(context.Background(), redisOptions, []string{worker.URL}, nil, func(context.Context, *http.Request) (Identity, error) {
			return Identity{UserID: user, Token: user}, nil
		}, nil)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(g.Close)
		server := httptest.NewServer(g.Handler())
		t.Cleanup(server.Close)
		conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http")+"/socket.io/?EIO=4&transport=websocket", nil)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = conn.Close() })
		_ = conn.SetReadDeadline(time.Now().Add(4 * time.Second))
		if _, _, err := conn.ReadMessage(); err != nil {
			t.Fatal(err)
		}
		if err := conn.WriteMessage(websocket.TextMessage, []byte(`40{"token":"`+user+`"}`)); err != nil {
			t.Fatal(err)
		}
		if _, frame, err := conn.ReadMessage(); err != nil || !strings.HasPrefix(string(frame), "40") {
			t.Fatalf("%s not connected: %s %v", user, frame, err)
		}
		return g, conn
	}
	g, alice := connect("alice")
	_, bob := connect("bob")
	if err := g.EmitAll(context.Background(), "profile:changed", map[string]string{"scope": "unit"}); err != nil {
		t.Fatal(err)
	}
	for _, conn := range []*websocket.Conn{alice, bob} {
		if _, frame, err := conn.ReadMessage(); err != nil || string(frame) != `42["profile:changed",{"scope":"unit"}]` {
			t.Fatalf("unexpected profile notification: %s %v", frame, err)
		}
	}
}
