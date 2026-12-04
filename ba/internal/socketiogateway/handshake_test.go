package socketiogateway

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	redisserver "github.com/alicebob/miniredis/v2/server"
	"github.com/gorilla/websocket"
	"github.com/redis/go-redis/v9"
	"github.com/zishang520/socket.io/servers/socket/v3"
)

func handshakeGateway(t *testing.T, workers ...string) (*Gateway, *miniredis.Miniredis) {
	t.Helper()
	mini := miniredis.RunT(t)
	g, err := New(context.Background(), &redis.Options{Addr: mini.Addr()}, workers, nil,
		func(context.Context, *http.Request) (Identity, error) {
			return Identity{UserID: "owner", Username: "Owner", Token: "verified"}, nil
		}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(g.Close)
	return g, mini
}

func openHandshake(t *testing.T, g *Gateway) (*websocket.Conn, string) {
	t.Helper()
	server := httptest.NewServer(g.Handler())
	t.Cleanup(server.Close)
	addr := "ws" + strings.TrimPrefix(server.URL, "http") + "/socket.io/?EIO=4&transport=websocket"
	conn, _, err := websocket.DefaultDialer.Dial(addr, http.Header{"X-Forwarded-Host": {"EXAMPLE.test:8443"}, "X-Forwarded-Proto": {"https"}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	_ = conn.SetReadDeadline(time.Now().Add(4 * time.Second))
	_, open, err := conn.ReadMessage()
	var data struct{ SID string }
	if err != nil || len(open) == 0 || open[0] != '0' || json.Unmarshal(open[1:], &data) != nil || data.SID == "" {
		t.Fatalf("Engine.IO open: %s (%v)", open, err)
	}
	if err := conn.WriteMessage(websocket.TextMessage, []byte("40{}")); err != nil {
		t.Fatal(err)
	}
	return conn, data.SID
}

func eventually(t *testing.T, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for !condition() {
		if time.Now().After(deadline) {
			t.Fatal("condition did not become true")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestHandshakeCloseCleansLeaseBeforeNamespaceConnect(t *testing.T) {
	for _, phase := range []string{"during-set", "after-set"} {
		t.Run(phase, func(t *testing.T) {
			g, mini := handshakeGateway(t)
			writing, resume := make(chan string, 1), make(chan struct{})
			removed, finalized := make(chan struct{}), make(chan struct{})
			if phase == "during-set" {
				mini.Server().SetPreHook(func(_ *redisserver.Peer, cmd string, args ...string) bool {
					if len(args) != 0 && strings.HasPrefix(args[0], prefix+"sid:") {
						switch cmd {
						case "SET":
							writing <- args[0]
							<-resume
						case "DEL":
							close(removed)
						}
					}
					return false
				})
			} else {
				g.io.Use(func(s *socket.Socket, next func(*socket.ExtendedError)) {
					writing <- prefix + "sid:" + string(s.Id())
					<-resume
					next(nil)
					close(finalized)
				})
			}
			released := false
			defer func() {
				if !released {
					close(resume)
				}
			}()
			conn, engineID := openHandshake(t, g)
			var key string
			select {
			case key = <-writing:
			case <-time.After(3 * time.Second):
				t.Fatal("handshake did not reach attach")
			}
			if len(g.authSlots) != 0 {
				t.Fatal("attach still holds an auth slot")
			}
			if mini.Exists(key) != (phase == "after-set") {
				t.Fatalf("unexpected lease in %s", phase)
			}
			engineSocket, ok := g.io.Engine().Clients().Load(engineID)
			if !ok {
				t.Fatal("engine socket missing")
			}
			engineSocket.Close(true)
			close(resume)
			released = true
			if _, frame, err := conn.ReadMessage(); err == nil {
				t.Fatalf("closed transport received %s", frame)
			}
			done := removed
			if phase == "after-set" {
				done = finalized
			}
			select {
			case <-done:
			case <-time.After(3 * time.Second):
				t.Fatal("lease cleanup did not complete")
			}
			eventually(t, func() bool {
				g.mu.RLock()
				defer g.mu.RUnlock()
				return len(g.peers) == 0 && !mini.Exists(key)
			})
		})
	}
}

func TestGoOnlyPeerRenewsAndReceivesUserRoomAfterConnect(t *testing.T) {
	g, mini := handshakeGateway(t)
	waiting, resume := make(chan string, 1), make(chan struct{})
	g.io.Use(func(s *socket.Socket, next func(*socket.ExtendedError)) {
		waiting <- string(s.Id())
		<-resume
		next(nil)
	})
	defer func() {
		select {
		case <-resume:
		default:
			close(resume)
		}
	}()
	conn, _ := openHandshake(t, g)
	var sid string
	select {
	case sid = <-waiting:
	case <-time.After(3 * time.Second):
		t.Fatal("namespace did not reach the commit point")
	}
	key := prefix + "sid:" + sid
	leaseValue, err := mini.Get(key)
	if err != nil || strings.Contains(leaseValue, "verified") || strings.Contains(leaseValue, "token") {
		t.Fatalf("unexpected lease %q (%v)", leaseValue, err)
	}
	// Send a relay frame after joining the room, with CONNECT still pending.
	g.deliver(record{Op: "emit", Event: "too-early", To: "user:owner", Args: encode([]any{})})
	close(resume)
	if _, frame, err := conn.ReadMessage(); err != nil || !strings.HasPrefix(string(frame), "40") {
		t.Fatalf("CONNECT must be first: %s %v", frame, err)
	}
	eventually(t, func() bool {
		g.mu.RLock()
		defer g.mu.RUnlock()
		return g.peers[sid] != nil && g.peers[sid].receivesRelay()
	})
	for range 7 {
		mini.FastForward(5 * time.Second)
		g.renewPeers()
	}
	if !mini.Exists(key) || mini.Exists(prefix+"workers:"+sid) {
		t.Fatal("Go-only connection did not survive beyond the lease window")
	}
	if err := g.EmitRoom(context.Background(), "user-update", "user:owner", nil); err != nil {
		t.Fatal(err)
	}
	if _, frame, err := conn.ReadMessage(); err != nil || string(frame) != `42["user-update",null]` {
		t.Fatalf("user-room push: %s %v", frame, err)
	}
	mini.Del(key)
	g.renewPeers()
	if mini.Exists(key) {
		t.Fatal("renewal recreated a deleted lease")
	}
}
