package socketiogateway

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/zishang520/socket.io/servers/socket/v3"
)

func TestDeliveryACKsAreIndependentAndBoundedPerSession(t *testing.T) {
	g := &Gateway{ctx: context.Background(), peers: map[string]*peer{}, io: newSocketServer()}
	connected := make(chan *peer, 1)
	g.io.On("connection", func(args ...any) {
		s := args[0].(*socket.Socket)
		p := &peer{socket: s, user: "owner"}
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
	p := <-connected
	sid := string(p.socket.Id())
	delivered := make(chan string, 4)
	access := func(context.Context, string, string) (string, error) { return "owner", nil }
	send := func(id string, ack bool) string {
		t.Helper()
		var callback func(bool)
		if ack {
			callback = func(ok bool) {
				if ok {
					delivered <- id
				}
			}
		}
		if err := g.sendRunner(context.Background(), sid, id, []map[string]any{{"type": "llm:content:delta"}}, false, callback, access); err != nil {
			t.Fatal(err)
		}
		_, raw, err := conn.ReadMessage()
		if err != nil {
			t.Fatal(err)
		}
		frame := string(raw)
		bracket := strings.Index(frame, "[")
		if !strings.HasPrefix(frame, "42") || bracket < 2 {
			t.Fatalf("unexpected packet %s", frame)
		}
		var args []any
		if err := json.Unmarshal(raw[bracket:], &args); err != nil {
			t.Fatal(err)
		}
		if args[0] != "turn:events" || args[1].(map[string]any)["session_id"] != id {
			t.Fatal(args)
		}
		return frame[2:bracket]
	}
	first := send("s1", true)
	second := send("s2", true)
	if first == "" || second == "" || first == second {
		t.Fatal("missing independent ACK IDs", first, second)
	}
	// Hundreds of further diagnostic candidates still send without extra ACKs.
	for i := 0; i < 100; i++ {
		for _, id := range []string{"s1", "s2"} {
			if ack := send(id, true); ack != "" {
				t.Fatal("unbounded callbacks", ack)
			}
		}
	}
	if p.socket.Acks().Len() != 2 {
		t.Fatal("unexpected callback count", p.socket.Acks().Len())
	}
	ack := func(id string) {
		t.Helper()
		if err := conn.WriteMessage(websocket.TextMessage, []byte(`43`+id+`[{"delivered":true}]`)); err != nil {
			t.Fatal(err)
		}
	}
	ack(second)
	select {
	case id := <-delivered:
		if id != "s2" {
			t.Fatal(id)
		}
	case <-time.After(time.Second):
		t.Fatal("second session blocked by first ACK")
	}
	if _, pending := p.deliveryPending.Load("s1"); !pending {
		t.Fatal("second ACK cleared first session")
	}
	// Finishing one measurement permits another turn in that session.
	third := send("s2", true)
	if third == "" {
		t.Fatal("completed session slot not released")
	}
	ack(first)
	select {
	case id := <-delivered:
		if id != "s1" {
			t.Fatal(id)
		}
	case <-time.After(time.Second):
		t.Fatal("first ACK missing")
	}
	if ack := send("viewer-or-replay", false); ack != "" {
		t.Fatal("delivery without observer requested ACK")
	}
	ack(third)
	select {
	case <-delivered:
	case <-time.After(time.Second):
		t.Fatal("third ACK missing")
	}
}
