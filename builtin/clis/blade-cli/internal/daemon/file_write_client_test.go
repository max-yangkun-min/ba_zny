package daemon

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestWebSocketStagedWriteConnectionLifetime(t *testing.T) {
	s, _ := stagedServer(t)
	connections := make(chan *websocket.Conn, 2)
	upgrader := websocket.Upgrader{}
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		connections <- conn
	}))
	defer backend.Close()
	c := &Client{server: s}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	cfg := ClientConfig{Backend: backend.URL, BladeHome: s.home}
	start := func() (*websocket.Conn, <-chan error) {
		done := make(chan error, 1)
		go func() { done <- c.connectAndRun(ctx, cfg) }()
		select {
		case conn := <-connections:
			t.Cleanup(func() { conn.Close() })
			return conn, done
		case err := <-done:
			t.Fatalf("connect: %v", err)
		case <-time.After(3 * time.Second):
			t.Fatal("WebSocket did not connect")
		}
		return nil, nil
	}
	sequence := 0
	call := func(conn *websocket.Conn, method string, p any) response {
		t.Helper()
		sequence++
		requestID := fmt.Sprint(sequence)
		if err := conn.WriteJSON(map[string]any{"id": requestID, "method": method, "params": p}); err != nil {
			t.Fatal(err)
		}
		conn.SetReadDeadline(time.Now().Add(3 * time.Second))
		var r struct {
			response
			ID string `json:"id"`
		}
		if err := conn.ReadJSON(&r); err != nil {
			t.Fatal(err)
		}
		if r.ID != requestID {
			t.Fatalf("reply moved between connections: got %q, want %q", r.ID, requestID)
		}
		return r.response
	}
	first, firstDone := start()
	p := stagedParams(writeFileParams{Path: filepath.Join(s.home, "native.txt"), AgentAccess: true}, []byte("native"))
	r := call(first, "begin_file_write", p)
	requireRuntimeOK(t, r)
	id := r.Result.(map[string]any)["write_id"].(string)
	s.fileWriteMu.Lock()
	oldOwner := s.fileWrites[id].owner
	s.fileWriteMu.Unlock()
	c.mu.Lock()
	oldConnection := c.conn
	c.mu.Unlock()
	first.Close()
	<-firstDone
	s.fileWriteMu.Lock()
	remaining := len(s.fileWrites)
	s.fileWriteMu.Unlock()
	if remaining != 0 {
		t.Fatal("WebSocket close retained spool")
	}
	second, secondDone := start()
	if r := call(second, "commit_file_write", map[string]string{"write_id": id}); r.Code != "file_write_missing" {
		t.Fatalf("new connection reused old handle: %+v", r)
	}
	// A delayed old-connection request must neither open a spool nor send its
	// result over the new socket. The next reply must be for the next request.
	raw, _ := json.Marshal(map[string]any{"id": "late", "method": "begin_file_write", "params": p})
	c.handleRPCRequest(raw, oldConnection, oldOwner)
	r = call(second, "begin_file_write", p)
	requireRuntimeOK(t, r)
	id = r.Result.(map[string]any)["write_id"].(string)
	requireRuntimeOK(t, call(second, "write_file_chunk", map[string]any{"write_id": id, "offset": 0, "content_base64": "bmF0aXZl"}))
	requireRuntimeOK(t, call(second, "commit_file_write", map[string]string{"write_id": id}))
	got, err := os.ReadFile(p.Path)
	if err != nil || string(got) != "native" {
		t.Fatalf("native content=%q, %v", got, err)
	}
	second.Close()
	<-secondDone
}
