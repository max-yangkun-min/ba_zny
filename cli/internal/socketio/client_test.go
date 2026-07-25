package socketio

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestClientHandshakeCallAndEvent(t *testing.T) {
	upgrader := websocket.Upgrader{CheckOrigin: func(r *http.Request) bool { return true }}
	serverErr := make(chan error, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			serverErr <- err
			return
		}
		defer conn.Close()
		if err := conn.WriteMessage(websocket.TextMessage, []byte(`0{"sid":"engine-1","upgrades":[],"pingInterval":25000,"pingTimeout":20000}`)); err != nil {
			serverErr <- err
			return
		}
		_, authPacket, err := conn.ReadMessage()
		if err != nil {
			serverErr <- err
			return
		}
		if !strings.HasPrefix(string(authPacket), "40") {
			serverErr <- &testError{"unexpected auth packet: " + string(authPacket)}
			return
		}
		var auth map[string]string
		if err := json.Unmarshal(authPacket[2:], &auth); err != nil {
			serverErr <- err
			return
		}
		if auth["token"] != "secret" || auth["sdk"] != "blade-cli" || auth["sdk_version"] != "test-version" {
			serverErr <- &testError{"unexpected auth payload"}
			return
		}
		if err := conn.WriteMessage(websocket.TextMessage, []byte(`40{"sid":"socket-1"}`)); err != nil {
			serverErr <- err
			return
		}
		_, callPacket, err := conn.ReadMessage()
		if err != nil {
			serverErr <- err
			return
		}
		if !strings.HasPrefix(string(callPacket), `421["session:subscribe"`) {
			serverErr <- &testError{"unexpected call packet: " + string(callPacket)}
			return
		}
		if err := conn.WriteMessage(websocket.TextMessage, []byte(`431[{"ok":true,"session_id":"s1"}]`)); err != nil {
			serverErr <- err
			return
		}
		if err := conn.WriteMessage(websocket.TextMessage, []byte(`42["chat:end",{"session_id":"s1","status":"paused"}]`)); err != nil {
			serverErr <- err
			return
		}
		_, _, _ = conn.ReadMessage()
	}))
	defer server.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	client := New(server.URL, "secret", "test-version")
	if err := client.Connect(ctx); err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	ack, err := client.Call(ctx, "session:subscribe", map[string]any{"session_id": "s1"})
	if err != nil {
		t.Fatal(err)
	}
	if ok, _ := ack["ok"].(bool); !ok {
		t.Fatalf("ack = %#v", ack)
	}
	select {
	case event := <-client.Events():
		if event.Name != "chat:end" || event.SessionID != "s1" || event.Status != "paused" {
			t.Fatalf("event = %#v", event)
		}
	case err := <-serverErr:
		t.Fatal(err)
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
}

func TestClientDiscardsReplayEventsBeforeCallAck(t *testing.T) {
	upgrader := websocket.Upgrader{CheckOrigin: func(r *http.Request) bool { return true }}
	serverErr := make(chan error, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			serverErr <- err
			return
		}
		defer conn.Close()
		if err := conn.WriteMessage(websocket.TextMessage, []byte(`0{"sid":"engine-1"}`)); err != nil {
			serverErr <- err
			return
		}
		if _, _, err := conn.ReadMessage(); err != nil {
			serverErr <- err
			return
		}
		if err := conn.WriteMessage(websocket.TextMessage, []byte(`40{"sid":"socket-1"}`)); err != nil {
			serverErr <- err
			return
		}
		if _, _, err := conn.ReadMessage(); err != nil {
			serverErr <- err
			return
		}
		for index := 0; index < 100; index++ {
			packet := `42["turn:events",{"session_id":"s1","events":[]}]`
			if err := conn.WriteMessage(websocket.TextMessage, []byte(packet)); err != nil {
				serverErr <- err
				return
			}
		}
		if err := conn.WriteMessage(websocket.TextMessage, []byte(`431[{"ok":true}]`)); err != nil {
			serverErr <- err
			return
		}
		if err := conn.WriteMessage(websocket.TextMessage, []byte(`42["chat:end",{"session_id":"s1","status":"completed"}]`)); err != nil {
			serverErr <- err
			return
		}
		_, _, _ = conn.ReadMessage()
	}))
	defer server.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	client := New(server.URL, "secret", "test-version")
	if err := client.Connect(ctx); err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	if _, err := client.Call(ctx, "session:subscribe", map[string]any{"session_id": "s1"}); err != nil {
		t.Fatal(err)
	}
	select {
	case event := <-client.Events():
		if event.Name != "chat:end" {
			t.Fatalf("event = %#v", event)
		}
	case err := <-serverErr:
		t.Fatal(err)
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
}

func TestClientAuthenticationErrorIsTyped(t *testing.T) {
	upgrader := websocket.Upgrader{CheckOrigin: func(r *http.Request) bool { return true }}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		_ = conn.WriteMessage(websocket.TextMessage, []byte(`0{"sid":"engine-1"}`))
		_, _, _ = conn.ReadMessage()
		_ = conn.WriteMessage(websocket.TextMessage, []byte(`44{"message":"invalid token"}`))
	}))
	defer server.Close()

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	err := New(server.URL, "expired", "test-version").Connect(ctx)
	if !errors.Is(err, ErrAuthentication) {
		t.Fatalf("error = %v, want ErrAuthentication", err)
	}
}

func TestWebsocketURLKeepsBasePath(t *testing.T) {
	got, err := websocketURL("https://example.test/blade/")
	if err != nil {
		t.Fatal(err)
	}
	if got != "wss://example.test/blade/socket.io/?EIO=4&transport=websocket" {
		t.Fatalf("url = %q", got)
	}
}

type testError struct{ message string }

func (e *testError) Error() string { return e.message }
