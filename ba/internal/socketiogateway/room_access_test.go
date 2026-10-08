package socketiogateway

import (
	"context"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/zishang520/socket.io/servers/socket/v3"
)

func TestCommittedRevocationBlocksStaleRoomAndLaterJoin(t *testing.T) {
	var revoked atomic.Bool
	g := &Gateway{ctx: context.Background(), peers: map[string]*peer{}, roomMembers: func(context.Context, string) (map[string]bool, error) {
		return map[string]bool{"viewer": !revoked.Load()}, nil
	}}
	g.io = newSocketServer()
	connected := make(chan *peer, 1)
	g.io.On("connection", func(args ...any) {
		s := args[0].(*socket.Socket)
		p := &peer{socket: s, user: "viewer"}
		g.mu.Lock()
		g.peers[string(s.Id())] = p
		g.mu.Unlock()
		connected <- p
	})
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
	if err = conn.WriteMessage(websocket.TextMessage, []byte(`40{}`)); err != nil {
		t.Fatal(err)
	}
	if _, _, err = conn.ReadMessage(); err != nil {
		t.Fatal(err)
	}
	var p *peer
	select {
	case p = <-connected:
	case <-time.After(3 * time.Second):
		t.Fatal("connection missing")
	}
	sid := string(p.socket.Id())
	room := "chat-room:private"
	g.control(record{Op: "join", SID: sid, Room: room})
	g.deliver(record{Op: "emit", Event: "room:message", To: room, Args: encode([]any{"before"})})
	if _, frame, err := conn.ReadMessage(); err != nil || !strings.Contains(string(frame), "before") {
		t.Fatalf("authorized delivery %s %v", frame, err)
	}
	// Keep the stale room deliberately: eviction has not reached this gateway.
	revoked.Store(true)
	g.deliver(record{Op: "emit", Event: "room:message", To: room, Args: encode([]any{"private-after-revocation"})})
	g.control(record{Op: "leave", SID: sid, Room: room})
	g.control(record{Op: "join", SID: sid, Room: room})
	if p.socket.Rooms().Has(socket.Room(room)) {
		t.Fatal("revoked viewer rejoined")
	}
	conn.SetReadDeadline(time.Now().Add(100 * time.Millisecond))
	if _, frame, err := conn.ReadMessage(); err == nil {
		t.Fatalf("revoked viewer received %s", frame)
	}
}
