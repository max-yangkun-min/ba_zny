package main

import (
	"context"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestBrowserSocketHTTPAuthAndWebSocket(t *testing.T) {
	path := filepath.Join(t.TempDir(), "browser.sock")
	listener, err := browserListener("invalid TCP address", path)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	info, err := os.Stat(path)
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatalf("socket permissions: %v %v", info, err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, "ready") })
	mux.HandleFunc("/stream", func(w http.ResponseWriter, r *http.Request) {
		conn, err := (&websocket.Upgrader{}).Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		kind, data, err := conn.ReadMessage()
		if err == nil {
			conn.WriteMessage(kind, data)
		}
	})
	server := &http.Server{Handler: requireAuth("test-token", mux)}
	defer server.Close()
	go server.Serve(listener)
	dial := func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", path)
	}
	transport := &http.Transport{DialContext: dial}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, Timeout: 2 * time.Second}
	for _, token := range []string{"", "wrong", "test-token"} {
		req, _ := http.NewRequest("GET", "http://browser/health", nil)
		req.Header.Set("X-Browserd-Token", token)
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		want := http.StatusForbidden
		if token == "test-token" {
			want = http.StatusOK
		}
		if resp.StatusCode != want {
			t.Fatalf("token %q: %d", token, resp.StatusCode)
		}
	}
	d := websocket.Dialer{NetDialContext: dial, HandshakeTimeout: 2 * time.Second}
	conn, _, err := d.Dial("ws://browser/stream", http.Header{"X-Browserd-Token": []string{"test-token"}})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
	if err := conn.WriteMessage(websocket.TextMessage, []byte("frame")); err != nil {
		t.Fatal(err)
	}
	_, data, err := conn.ReadMessage()
	if err != nil || string(data) != "frame" {
		t.Fatalf("echo=%q err=%v", data, err)
	}
}

func TestBrowserSocketDoesNotReplaceExistingEndpoint(t *testing.T) {
	path := filepath.Join(t.TempDir(), "browser.sock")
	listener, err := browserListener("", path)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	if second, err := browserListener("", path); err == nil {
		second.Close()
		t.Fatal("replaced active listener")
	}
	conn, err := net.Dial("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	conn.Close()
	file := filepath.Join(t.TempDir(), "important")
	if err := os.WriteFile(file, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	if listener, err := browserListener("", file); err == nil {
		listener.Close()
		t.Fatal("replaced regular file")
	}
	if data, _ := os.ReadFile(file); string(data) != "keep" {
		t.Fatal("deleted regular file")
	}
}
