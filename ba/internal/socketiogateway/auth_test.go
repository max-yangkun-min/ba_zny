package socketiogateway

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/gorilla/websocket"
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
				// Stop before business setup; this test targets the real handshake headers.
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
