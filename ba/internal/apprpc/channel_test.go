package apprpc

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"github.com/alicebob/miniredis/v2"
	"github.com/gorilla/websocket"
	"github.com/redis/go-redis/v9"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

const capability = "test-source-secret-123456789"

func setup(t *testing.T) (*Gateway, *Gateway, string) {
	t.Helper()
	mini := miniredis.RunT(t)
	opts := &redis.Options{Addr: mini.Addr()}
	a := New(context.Background(), opts, func(_ context.Context, r *http.Request) (string, error) {
		if r.Header.Get("Authorization") == "Bearer alice" {
			return "alice", nil
		}
		return "", errors.New("bad token")
	})
	b := New(context.Background(), opts, nil)
	s := httptest.NewServer(a)
	t.Cleanup(func() { a.Close(); b.Close(); s.Close() })
	return a, b, "ws" + strings.TrimPrefix(s.URL, "http")
}
func register(t *testing.T, address, token string) (*websocket.Conn, Message) {
	t.Helper()
	dialer := *websocket.DefaultDialer
	dialer.Subprotocols = []string{"blade-rpc", "blade-bearer." + base64.RawURLEncoding.EncodeToString([]byte(token))}
	conn, _, err := dialer.Dial(address, nil)
	if err != nil {
		t.Fatal(err)
	}
	if conn.Subprotocol() != "blade-rpc" {
		t.Fatal("credential echoed in negotiated protocol")
	}
	t.Cleanup(func() { _ = conn.Close() })
	params, _ := json.Marshal(map[string]string{"providerId": "provider", "capability": capability})
	if err = conn.WriteJSON(Message{JSONRPC: "2.0", ID: "register", Method: "provider/register", Params: params}); err != nil {
		t.Fatal(err)
	}
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	var response Message
	if err = conn.ReadJSON(&response); err != nil {
		t.Fatal(err)
	}
	return conn, response
}
func TestCrossGatewayCallsIsolationAndDuplicateRegistration(t *testing.T) {
	_, caller, address := setup(t)
	conn, accepted := register(t, address, "alice")
	if accepted.Error != nil {
		t.Fatal(accepted.Error)
	}
	if err := conn.WriteJSON(Message{JSONRPC: "2.0", Method: "ping"}); err != nil {
		t.Fatal(err)
	}
	var pong Message
	if err := conn.ReadJSON(&pong); err != nil || pong.Method != "pong" || pong.JSONRPC != "2.0" {
		t.Fatalf("heartbeat reply: %+v, %v", pong, err)
	}
	duplicate, rejected := register(t, address, "alice")
	_ = duplicate.Close()
	if rejected.Error == nil {
		t.Fatal("duplicate provider accepted")
	}
	for _, identity := range []struct{ user, secret string }{{"bob", capability}, {"alice", "wrong-source-secret"}} {
		var result any
		if err := caller.Call(context.Background(), identity.user, "provider", identity.secret, "tools/list", nil, &result); !errors.Is(err, ErrOffline) {
			t.Fatalf("identity bypass: %v", err)
		}
	}
	seen := make(chan Message, 1)
	go func() {
		var message Message
		if conn.ReadJSON(&message) == nil {
			seen <- message
			_ = conn.WriteJSON(Message{JSONRPC: "2.0", ID: message.ID, Result: json.RawMessage(`{"ok":true}`)})
		}
	}()
	var result struct {
		OK bool `json:"ok"`
	}
	if err := caller.Call(context.Background(), "alice", "provider", capability, "tools/call", map[string]any{"sessionId": "session", "name": "echo", "arguments": map[string]any{}}, &result); err != nil || !result.OK {
		t.Fatalf("call: %+v %v", result, err)
	}
	if message := <-seen; message.Method != "tools/call" {
		t.Fatal(message)
	}
}
func TestCancellationAndDisconnectDoNotReplay(t *testing.T) {
	_, caller, address := setup(t)
	conn, accepted := register(t, address, "alice")
	if accepted.Error != nil {
		t.Fatal(accepted.Error)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		var result any
		done <- caller.Call(ctx, "alice", "provider", capability, "tools/call", nil, &result)
	}()
	var request Message
	if err := conn.ReadJSON(&request); err != nil {
		t.Fatal(err)
	}
	cancel()
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	var notice Message
	if err := conn.ReadJSON(&notice); err != nil {
		t.Fatal(err)
	}
	if notice.Method != "notifications/cancelled" {
		t.Fatalf("no cancellation: %+v", notice)
	}
	var params struct {
		RequestID string `json:"requestId"`
	}
	_ = json.Unmarshal(notice.Params, &params)
	if params.RequestID != request.ID {
		t.Fatal("wrong cancellation")
	}
	go func() {
		var result any
		done <- caller.Call(context.Background(), "alice", "provider", capability, "tools/call", nil, &result)
	}()
	if err := conn.ReadJSON(&request); err != nil {
		t.Fatal(err)
	}
	_ = conn.Close()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("disconnect succeeded")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("disconnect left pending call")
	}
}

func TestUnauthorizedHandshakeRejectedBeforeUpgrade(t *testing.T) {
	_, _, address := setup(t)
	for _, token := range []string{"", "invalid"} {
		dialer := *websocket.DefaultDialer
		if token != "" {
			dialer.Subprotocols = []string{"blade-rpc", "blade-bearer." + base64.RawURLEncoding.EncodeToString([]byte(token))}
		}
		conn, response, err := dialer.Dial(address, http.Header{"Cookie": {"session=alice"}})
		if conn != nil {
			conn.Close()
			t.Fatal("unauthorized connection upgraded")
		}
		if err == nil || response == nil || response.StatusCode != http.StatusUnauthorized {
			t.Fatalf("handshake should reject immediately: %v %v", response, err)
		}
		response.Body.Close()
	}
}
