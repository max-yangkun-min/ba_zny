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
	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/gorilla/websocket"
	"github.com/redis/go-redis/v9"
)

// Exercise the public Socket.IO error packet, rather than Python's trusted
// business connect handler. A temporary failure must not turn into logout.
func TestHandshakeAuthFailure(t *testing.T) {
	for _, c := range []struct {
		name, code string
		status     int
	}{
		{"busy", "auth_busy", 429}, {"upstream", "auth_busy", 503}, {"invalid", "unauthorized", 401},
	} {
		t.Run(c.name, func(t *testing.T) {
			g := &Gateway{ctx: context.Background(), authSlots: make(chan struct{}, 20), auth: func(context.Context, *http.Request) (Identity, error) {
				return Identity{}, &auth.UpstreamError{Status: c.status}
			}}
			g.io = newSocketServer()
			g.io.Use(g.authenticate)
			server := httptest.NewServer(g.Handler())
			defer server.Close()
			defer g.io.Close(nil)
			conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http")+"/socket.io/?EIO=4&transport=websocket", nil)
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			conn.SetReadDeadline(time.Now().Add(3 * time.Second))
			if _, _, err = conn.ReadMessage(); err != nil {
				t.Fatal(err)
			}
			if err = conn.WriteMessage(websocket.TextMessage, []byte(`40{"token":"fixture"}`)); err != nil {
				t.Fatal(err)
			}
			_, frame, err := conn.ReadMessage()
			if err != nil {
				t.Fatal(err)
			}
			if !strings.HasPrefix(string(frame), "44") {
				t.Fatalf("unexpected frame %s", frame)
			}
			var data struct {
				Data map[string]any `json:"data"`
			}
			if err = json.Unmarshal(frame[2:], &data); err != nil {
				t.Fatal(err)
			}
			if data.Data["code"] != c.code {
				t.Fatalf("error data %v", data.Data)
			}
			if c.code == "auth_busy" && (data.Data["status"] != float64(429) || data.Data["retry_after"] != float64(1)) {
				t.Fatalf("lost temporary error fields: %v", data.Data)
			}
		})
	}
}

func TestHandshakeKeepsAppOriginCookieIsolation(t *testing.T) {
	t.Setenv("BLADE_APP_DOMAIN", "example.com")
	for _, c := range []struct{ name, origin, body, token string }{
		{"application cookie", "https://3000-session-test.example.com", `40{}`, ""},
		{"application explicit token", "https://3000-session-test.example.com", `40{"token":"explicit"}`, "explicit"},
		{"platform cookie", "https://agent.example.com", `40{}`, "ambient"},
	} {
		t.Run(c.name, func(t *testing.T) {
			selected := make(chan auth.Credential, 1)
			g := &Gateway{ctx: context.Background(), authSlots: make(chan struct{}, 20), auth: func(_ context.Context, r *http.Request) (Identity, error) {
				selected <- auth.SelectCredential(r, "blade_token", false)
				return Identity{}, &auth.UpstreamError{Status: 401}
			}}
			g.io = newSocketServer()
			g.io.Use(g.authenticate)
			server := httptest.NewServer(g.Handler())
			defer server.Close()
			defer g.io.Close(nil)
			conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http")+"/socket.io/?EIO=4&transport=websocket", http.Header{"Origin": {c.origin}, "Cookie": {"blade_token=ambient"}})
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			conn.SetReadDeadline(time.Now().Add(3 * time.Second))
			if _, _, err = conn.ReadMessage(); err != nil {
				t.Fatal(err)
			}
			if err = conn.WriteMessage(websocket.TextMessage, []byte(c.body)); err != nil {
				t.Fatal(err)
			}
			if _, _, err = conn.ReadMessage(); err != nil {
				t.Fatal(err)
			}
			if got := <-selected; got.Token != c.token {
				t.Fatalf("selected %v, want token %q", got, c.token)
			}
		})
	}
}

// Exercise the same namespace packets that socket.io-client receives. Only the
// test clock window is bypassed; admission, dispatch and disconnect are real.
func TestEstablishedBrowserLogin(t *testing.T) {
	for _, event := range []string{"chat", "heartbeat"} {
		t.Run(event, func(t *testing.T) { checkEstablishedLogin(t, event) })
	}
}

func checkEstablishedLogin(t *testing.T, event string) {
	worker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(map[string]any{"generation": "worker"})
	}))
	defer worker.Close()
	var status, checks, sends atomic.Int32
	g, err := New(context.Background(), &redis.Options{Addr: miniredis.RunT(t).Addr()}, []string{worker.URL}, nil,
		func(context.Context, *http.Request) (Identity, error) {
			return Identity{UserID: "alice", VerifyBrowserLogin: func(context.Context) error {
				checks.Add(1)
				if code := status.Load(); code != 0 {
					return &auth.UpstreamError{Status: int(code)}
				}
				return nil
			}}, nil
		}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer g.Close()
	g.ConfigureBusiness(map[string]BusinessHandler{"chat:send": func(context.Context, Identity, []any) (any, error) {
		sends.Add(1)
		return map[string]any{"ok": true}, nil
	}})
	server := httptest.NewServer(g.Handler())
	defer server.Close()
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http")+"/socket.io/?EIO=4&transport=websocket", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	read := func() string {
		t.Helper()
		conn.SetReadDeadline(time.Now().Add(5 * time.Second))
		_, data, err := conn.ReadMessage()
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
	write := func(frame string) {
		if err := conn.WriteMessage(websocket.TextMessage, []byte(frame)); err != nil {
			t.Fatal(err)
		}
	}
	read()
	write("40")
	connect := read()
	var connected struct {
		SID string `json:"sid"`
	}
	if !strings.HasPrefix(connect, "40") || json.Unmarshal([]byte(connect[2:]), &connected) != nil {
		t.Fatal(connect)
	}
	g.mu.RLock()
	login := g.peers[connected.SID].login
	g.mu.RUnlock()
	due := func() { login.mu.Lock(); login.next = time.Time{}; login.mu.Unlock() }
	send := func() string { write(`421["chat:send",{}]`); return read() }

	due()
	if !strings.Contains(send(), `"ok":true`) || !strings.Contains(send(), `"ok":true`) || checks.Load() != 1 {
		t.Fatal("valid messages did not share one check")
	}
	due()
	status.Store(503)
	if !strings.Contains(send(), "service_unavailable") || sends.Load() != 2 {
		t.Fatal("temporary failure dispatched chat")
	}
	due()
	status.Store(0)
	if !strings.Contains(send(), `"ok":true`) {
		t.Fatal("could not retry on same socket")
	}
	due()
	status.Store(401)
	if event == "heartbeat" {
		write("3")
	} else {
		write(`421["chat:send",{}]`)
	}
	if frame := read(); frame != `42["auth:login_rejected",{"user_id":"alice"}]` {
		t.Fatalf("missing rejected subject: %s", frame)
	}
	if frame := read(); frame != "41" || sends.Load() != 3 {
		t.Fatalf("revoked login: frame=%s sends=%d", frame, sends.Load())
	}
}
