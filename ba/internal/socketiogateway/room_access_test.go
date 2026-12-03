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
	"github.com/blade-hq/blade-agent/ba/internal/apprpc"
	"github.com/gorilla/websocket"
	"github.com/redis/go-redis/v9"
	"github.com/zishang520/socket.io/servers/socket/v3"
)

func TestRelayChecksOnlyLocallyTargetedRoomsAcrossTransports(t *testing.T) {
	const shared, second, empty, failed = "chat-room:shared", "chat-room:second", "chat-room:empty", "chat-room:failed"
	ctx := context.Background()
	acks := make(chan string, 2)
	worker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/internal/socket/connect" {
			var body struct {
				UserID string `json:"user_id"`
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Error(err)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"generation": "worker", "session": map[string]string{"user_id": body.UserID}})
			return
		}
		if r.URL.Path == "/api/internal/socket/ack" {
			var body struct{ Correlation string }
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Error(err)
			}
			acks <- body.Correlation
		}
		_, _ = w.Write([]byte(`{}`))
	}))
	defer worker.Close()
	options := &redis.Options{Addr: miniredis.RunT(t).Addr()}
	var sharedChecks, secondChecks, emptyChecks, failedChecks atomic.Int32
	var restricted atomic.Bool
	g, err := New(ctx, options, []string{worker.URL}, []byte("test-key"), func(_ context.Context, r *http.Request) (Identity, error) {
		user := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		return Identity{UserID: user, Token: user}, nil
	}, func(_ context.Context, room string) (map[string]bool, error) {
		switch room {
		case shared:
			sharedChecks.Add(1)
		case second:
			secondChecks.Add(1)
		case empty:
			emptyChecks.Add(1)
		case failed:
			failedChecks.Add(1)
			if restricted.Load() {
				return nil, errors.New("room ACL unavailable")
			}
		default:
			t.Errorf("unexpected ACL lookup for %q", room)
		}
		return map[string]bool{"alice": true, "bob": !restricted.Load()}, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	defer g.Close()
	tools := apprpc.New(ctx, options, nil)
	defer tools.Close()
	mux := http.NewServeMux()
	mux.Handle("/socket.io/", g.Handler())
	mux.Handle("/application", g.ApplicationHandler(tools))
	server := httptest.NewServer(mux)
	defer server.Close()
	dial := func(dialer *websocket.Dialer, path string) *websocket.Conn {
		t.Helper()
		conn, _, err := dialer.Dial("ws"+strings.TrimPrefix(server.URL, "http")+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
		return conn
	}
	client := dial(websocket.DefaultDialer, "/socket.io/?EIO=4&transport=websocket")
	defer client.Close()
	readSocket := func() string {
		t.Helper()
		_, frame, err := client.ReadMessage()
		if err != nil {
			t.Fatal(err)
		}
		return string(frame)
	}
	readSocket() // Engine.IO open
	if err := client.WriteMessage(websocket.TextMessage, []byte(`40{"token":"alice"}`)); err != nil {
		t.Fatal(err)
	}
	var connected struct{ SID string }
	if frame := readSocket(); !strings.HasPrefix(frame, "40") || json.Unmarshal([]byte(frame[2:]), &connected) != nil || connected.SID == "" {
		t.Fatalf("Socket.IO connect: %s", frame)
	}
	ticketRequest := httptest.NewRequest("POST", "/", strings.NewReader(`{"application_id":"test"}`))
	ticketRequest.Header.Set("Authorization", "Bearer bob")
	w := httptest.NewRecorder()
	g.ApplicationTicket(w, ticketRequest)
	var ticket struct{ Token string }
	if err := json.Unmarshal(w.Body.Bytes(), &ticket); err != nil || ticket.Token == "" {
		t.Fatalf("application ticket: HTTP %d, %v", w.Code, err)
	}
	app := dial(&websocket.Dialer{Subprotocols: []string{"blade-application", "blade-channel." + ticket.Token}}, "/application")
	defer app.Close()
	readApp := func() applicationFrame {
		t.Helper()
		var frame applicationFrame
		if err := app.ReadJSON(&frame); err != nil {
			t.Fatal(err)
		}
		return frame
	}
	var appSID string
	for _, request := range []applicationFrame{
		{ID: "bind", User: "bob", Method: "user/bind", Params: json.RawMessage(`{"token":"bob","user_id":"bob"}`)},
		{ID: "connect", User: "bob", Method: "socket/connect"},
	} {
		if err := app.WriteJSON(request); err != nil {
			t.Fatal(err)
		}
		reply := readApp()
		if reply.ID != request.ID || reply.Error != nil {
			t.Fatalf("application %s: %+v", request.Method, reply)
		}
		if request.Method == "socket/connect" {
			result, _ := reply.Result.(map[string]any)
			appSID, _ = result["sid"].(string)
		}
	}
	if appSID == "" {
		t.Fatal("application peer missing")
	}
	publish := func(r record) {
		t.Helper()
		raw, err := json.Marshal(r)
		if err != nil {
			t.Fatal(err)
		}
		if err := appendBusinessRecord.Run(ctx, g.redis, []string{prefix + "out", prefix + "tail", prefix + "out:retention"}, relayMaxBytes, relayMaxRecords, relayIdleSeconds, string(raw)).Err(); err != nil {
			t.Fatal(err)
		}
	}
	emit := func(event string, to, skip any) {
		publish(record{Op: "emit", Event: event, To: to, Skip: skip, Args: encode([]any{"payload"})})
	}
	wantSocket := func(event string) {
		t.Helper()
		if frame := readSocket(); frame != `42["`+event+`","payload"]` {
			t.Fatalf("Socket.IO expected %s, got %s", event, frame)
		}
	}
	wantApp := func(event string) {
		t.Helper()
		if frame := readApp(); frame.User != "bob" || frame.Event != event {
			t.Fatalf("application expected %s, got %+v", event, frame)
		}
	}
	for _, sid := range []string{connected.SID, appSID} {
		for _, room := range []string{shared, second, failed} {
			publish(record{Op: "join", SID: sid, Room: room})
		}
	}
	emit("empty", empty, nil)
	emit("skipped", shared, []string{connected.SID, appSID})
	emit("both", []string{shared, second, empty}, nil)
	emit("socket-direct", connected.SID, nil)
	emit("app-direct", appSID, nil)
	emit("barrier", nil, nil)
	wantSocket("both")
	wantSocket("socket-direct")
	wantSocket("barrier")
	wantApp("both")
	wantApp("app-direct")
	wantApp("barrier")
	if sharedChecks.Load() != 3 || secondChecks.Load() != 3 || failedChecks.Load() != 2 || emptyChecks.Load() != 0 {
		t.Fatalf("ACL calls shared=%d second=%d failed=%d empty=%d", sharedChecks.Load(), secondChecks.Load(), failedChecks.Load(), emptyChecks.Load())
	}
	publish(record{Op: "emit", Event: "with-ack", To: shared, Correlation: "room-ack", Worker: worker.URL, Args: encode([]any{"payload"})})
	socketFrame := readSocket()
	index := strings.IndexByte(socketFrame, '[')
	if !strings.HasPrefix(socketFrame, "42") || index <= 2 || socketFrame[index:] != `["with-ack","payload"]` {
		t.Fatalf("expected Socket.IO ACK packet, got %s", socketFrame)
	}
	if err := client.WriteMessage(websocket.TextMessage, []byte("43"+socketFrame[2:index]+"[]")); err != nil {
		t.Fatal(err)
	}
	appFrame := readApp()
	if appFrame.User != "bob" || appFrame.Event != "with-ack" || appFrame.AckID == "" {
		t.Fatalf("expected application ACK packet, got %+v", appFrame)
	}
	args, err := json.Marshal(encode([]any{}))
	if err != nil {
		t.Fatal(err)
	}
	if err := app.WriteJSON(applicationFrame{Method: "event/ack", User: "bob", AckID: appFrame.AckID, Params: args}); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		select {
		case correlation := <-acks:
			if correlation != "room-ack" {
				t.Fatalf("unexpected ACK correlation %q", correlation)
			}
		case <-time.After(time.Second):
			t.Fatal("correlated ACK did not reach worker")
		}
	}

	restricted.Store(true)
	emit("authorized", shared, nil)
	emit("barrier", nil, nil)
	wantSocket("authorized")
	wantSocket("barrier")
	wantApp("barrier")
	emit("fail-closed", []string{shared, failed, connected.SID}, nil)
	if _, frame, err := client.ReadMessage(); !websocket.IsCloseError(err, websocket.CloseNormalClosure, websocket.CloseGoingAway, websocket.CloseAbnormalClosure, websocket.CloseNoStatusReceived) {
		t.Fatalf("expected Socket.IO disconnect, got %s (%v)", frame, err)
	}
	if frame := readApp(); frame.Method != "socket/closed" || frame.User != "bob" {
		t.Fatalf("expected application peer disconnect, got %+v", frame)
	}
}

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

func TestAnonymousEventScopeIncludesEveryBatchItem(t *testing.T) {
	id := "00112233-4455-4677-8899-aabbccddeeff"
	payload := func(id string) map[string]any { return map[string]any{"session_id": id} }
	if !anonymousEventAllowed("chat:send", []any{payload(id)}, id) {
		t.Fatal("own chat denied")
	}
	if anonymousEventAllowed("chat:send", []any{payload("other")}, id) {
		t.Fatal("foreign chat allowed")
	}
	if anonymousEventAllowed("room:subscribe", []any{payload(id)}, id) {
		t.Fatal("account room allowed")
	}
	args := []any{map[string]any{"sessions": []any{payload(id), payload("other")}}}
	if anonymousEventAllowed("session:subscribe_batch", args, id) {
		t.Fatal("mixed batch allowed")
	}
	args = []any{map[string]any{"sessions": []any{payload(id)}}}
	if !anonymousEventAllowed("session:subscribe_batch", args, id) {
		t.Fatal("own batch denied")
	}
}
