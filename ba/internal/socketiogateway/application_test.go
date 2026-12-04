package socketiogateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/blade-hq/blade-agent/ba/internal/apprpc"
	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/gorilla/websocket"
	"github.com/redis/go-redis/v9"
	"github.com/zishang520/socket.io/servers/socket/v3"
)

func TestApplicationReplayWaitsForWriterCapacity(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		a := &applicationConnection{ctx: ctx, cancel: cancel, out: make(chan []byte, 1)}
		// Fill the byte budget, then release it exactly as the writer does.
		occupied := make([]byte, 8<<20)
		a.out <- occupied
		a.bytes.Store(int64(len(occupied)))
		finished := make(chan error, 1)
		go func() { finished <- a.sendRunner(applicationFrame{Event: "turn:events"}) }()
		synctest.Wait()
		select {
		case err := <-finished:
			t.Fatalf("replay did not wait for writer: %v", err)
		default:
		}
		if a.ctx.Err() != nil || a.bytes.Load() != 8<<20 {
			t.Fatal("replay disconnected the application or exceeded its budget")
		}
		raw := <-a.out
		a.bytes.Add(-int64(len(raw)))
		if err := <-finished; err != nil {
			t.Fatal(err)
		}
		if len(a.out) != 1 || a.ctx.Err() != nil {
			t.Fatal("replay was not queued after capacity became available")
		}
	})
}

func TestApplicationStalledReplayStillDisconnects(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		a := &applicationConnection{ctx: ctx, cancel: cancel, out: make(chan []byte, 1)}
		a.out <- []byte("occupied")
		if err := a.sendRunner(applicationFrame{Event: "turn:events"}); err == nil || ctx.Err() == nil {
			t.Fatal("stalled writer lost its timeout protection")
		}
	})
}

func TestApplicationTransportDisconnectReleasesSharedRouting(t *testing.T) {
	for _, cause := range []string{"transport", "rpc"} {
		t.Run(cause, func(t *testing.T) {
			mini := miniredis.RunT(t)
			options := &redis.Options{Addr: mini.Addr()}
			g, err := New(context.Background(), options, []string{"http://127.0.0.1:1"}, []byte("service-key"), func(_ context.Context, req *http.Request) (Identity, error) {
				user := strings.TrimPrefix(req.Header.Get("Authorization"), "Bearer ")
				return Identity{UserID: user}, nil
			}, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer g.Close()
			tools := apprpc.New(context.Background(), options, nil)
			defer tools.Close()
			w := httptest.NewRecorder()
			ticketRequest := httptest.NewRequest("POST", "/", strings.NewReader(`{"application_id":"app"}`))
			ticketRequest.Header.Set("Authorization", "Bearer alice")
			g.ApplicationTicket(w, ticketRequest)
			var ticket struct {
				Token string `json:"token"`
			}
			if err := json.Unmarshal(w.Body.Bytes(), &ticket); err != nil {
				t.Fatal(err)
			}
			server := httptest.NewServer(g.ApplicationHandler(tools))
			defer server.Close()
			dialer := websocket.Dialer{Subprotocols: []string{"blade-application", "blade-channel." + ticket.Token}}
			conn, _, err := dialer.Dial("ws"+strings.TrimPrefix(server.URL, "http"), nil)
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
			if err := conn.WriteJSON(applicationFrame{Method: "ping"}); err != nil {
				t.Fatal(err)
			}
			var pong applicationFrame
			if err := conn.ReadJSON(&pong); err != nil || pong.Method != "pong" || pong.User != "" {
				t.Fatalf("heartbeat reply: %+v, %v", pong, err)
			}
			for i := 0; i < 20; i++ {
				if err := conn.WriteJSON(applicationFrame{ID: fmt.Sprint(i), User: fmt.Sprintf("invalid-%d", i), Method: "user/bind", Params: json.RawMessage(`{"token":"alice","user_id":"bob"}`)}); err != nil {
					t.Fatal(err)
				}
				var rejected applicationFrame
				if err := conn.ReadJSON(&rejected); err != nil || rejected.Error == nil {
					t.Fatalf("invalid bind: %v %+v", err, rejected)
				}
			}
			if _, users := g.ApplicationStats(); users != 0 {
				t.Fatal("failed binds retained users")
			}
			// A binding request also waits for the routing session to finish initialization.
			if err := conn.WriteJSON(applicationFrame{ID: "bind", User: "alice", Method: "user/bind", Params: json.RawMessage(`{"token":"alice","user_id":"alice"}`)}); err != nil {
				t.Fatal(err)
			}
			_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
			var response applicationFrame
			if err := conn.ReadJSON(&response); err != nil || response.Error != nil {
				t.Fatalf("bind: %v %+v", err, response.Error)
			}
			sids := map[string]string{}
			for _, user := range []string{"alice", "bob"} {
				if user == "bob" {
					params := json.RawMessage(`{"token":"bob","user_id":"bob"}`)
					if err := conn.WriteJSON(applicationFrame{ID: "bind-bob", User: user, Method: "user/bind", Params: params}); err != nil {
						t.Fatal(err)
					}
					if err := conn.ReadJSON(&response); err != nil || response.Error != nil {
						t.Fatalf("second user bind: %+v %v", response, err)
					}
				}
				if err := conn.WriteJSON(applicationFrame{ID: "connect-" + user, User: user, Method: "socket/connect"}); err != nil {
					t.Fatal(err)
				}
				response = applicationFrame{}
				if err := conn.ReadJSON(&response); err != nil || response.Error != nil {
					t.Fatalf("logical connect: %+v %v", response, err)
				}
				sids[user] = response.Result.(map[string]any)["sid"].(string)
				if !mini.Exists(prefix + "sid:" + sids[user]) {
					t.Fatalf("lease missing for %s before ACK", user)
				}
			}
			if connections, users := g.ApplicationStats(); connections != 1 || users != 2 {
				t.Fatalf("connections=%d users=%d", connections, users)
			}
			if err := conn.WriteJSON(applicationFrame{ID: "unbind", User: "alice", Method: "user/unbind"}); err != nil {
				t.Fatal(err)
			}
			for _, method := range []string{"socket/closed", ""} {
				response = applicationFrame{}
				if err := conn.ReadJSON(&response); err != nil || response.Error != nil || response.User != "alice" || response.Method != method {
					t.Fatalf("unbind frame: %+v %v", response, err)
				}
			}
			eventually(t, func() bool { return !mini.Exists(prefix + "sid:" + sids["alice"]) })
			if _, users := g.ApplicationStats(); users != 1 || !mini.Exists(prefix+"sid:"+sids["bob"]) {
				t.Fatal("unbind did not preserve other user")
			}
			if err := g.EmitRoom(context.Background(), "user-update", "user:bob", nil); err != nil {
				t.Fatal(err)
			}
			if err := conn.ReadJSON(&response); err != nil || response.User != "bob" || response.Event != "user-update" {
				t.Fatalf("remaining user lost room push: %+v %v", response, err)
			}
			if cause == "rpc" {
				tools.Close()
			} else {
				g.CloseApplicationConnections()
			}
			if conn.ReadJSON(&response) == nil {
				t.Fatal("transport remained open")
			}
			eventually(t, func() bool { return !mini.Exists(prefix + "sid:" + sids["bob"]) })
			// Gateway close joins the handlers and removes every application registration.
			g.Close()
			if connections, _ := g.ApplicationStats(); connections != 0 {
				t.Fatal("application retained after close")
			}
			if connections, _ := tools.ConnectionStats(); connections != 0 {
				t.Fatal("shared tool subscription retained")
			}
		})
	}
}

func TestApplicationTicketRequiresUserCredentialAndBackendOrigin(t *testing.T) {
	g := &Gateway{key: []byte("service-key"), authSlots: make(chan struct{}, 1), auth: func(_ context.Context, r *http.Request) (Identity, error) {
		if r.Header.Get("Authorization") == "Bearer busy" {
			return Identity{}, &auth.UpstreamError{Status: 503}
		}
		if r.Header.Get("Authorization") != "Bearer alice" {
			return Identity{}, auth.ErrUnauthorized
		}
		return Identity{UserID: "alice"}, nil
	}}
	for _, item := range []struct {
		token, origin string
		status        int
	}{
		{"busy", "", 503}, {"", "", 401}, {"alice", "https://app.example", 403}, {"alice", "", 200},
	} {
		r := httptest.NewRequest("POST", "/api/app-channels", strings.NewReader(`{"application_id":"app"}`))
		r.Header.Set("Authorization", "Bearer "+item.token)
		r.Header.Set("Origin", item.origin)
		w := httptest.NewRecorder()
		g.ApplicationTicket(w, r)
		if w.Code != item.status {
			t.Fatalf("status %d, want %d", w.Code, item.status)
		}
		if w.Code == 200 && w.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("ticket cached")
		}
	}
}

func TestApplicationBindingRejectsMismatchedIdentityAndRevokesReplacedToken(t *testing.T) {
	g := &Gateway{authSlots: make(chan struct{}, 1), auth: func(_ context.Context, r *http.Request) (Identity, error) {
		if r.Header.Get("Cookie") != "" {
			t.Error("ambient cookie forwarded")
		}
		if r.Header.Get("Authorization") != "Bearer alice" {
			return Identity{}, errors.New("invalid credential")
		}
		return Identity{UserID: "alice"}, nil
	}}
	r := httptest.NewRequest("GET", "/", nil)
	r.Header.Set("Cookie", "ambient=bob")
	a := &applicationConnection{gateway: g, ctx: context.Background(), request: r, providers: map[string]string{}, out: make(chan []byte, 8)}
	u := &applicationUser{}
	bind := func(token, id string) error {
		params, _ := json.Marshal(map[string]string{"token": token, "user_id": id})
		_, err := a.control(u, applicationFrame{Method: "user/bind", User: "user", Params: params})
		return err
	}
	if bind("alice", "bob") == nil {
		t.Fatal("claimed identity accepted")
	}
	if bind("alice", "alice") != nil {
		t.Fatal("valid user rejected")
	}
	if bind("expired", "alice") == nil {
		t.Fatal("invalid replacement accepted")
	}
	if u.token != "" {
		t.Fatal("old token retained after credential replacement")
	}
	if _, err := a.control(u, applicationFrame{Method: "socket/connect"}); err == nil {
		t.Fatal("revoked binding remained usable")
	}
}

func TestApplicationAckCannotCrossUsers(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	a := &applicationConnection{ctx: ctx, cancel: cancel, acks: map[string]*applicationAck{}}
	called := 0
	a.acks["ack"] = &applicationAck{user: "alice", timer: time.NewTimer(time.Hour), callback: socket.Ack(func(args []any, err error) {
		called++
		if err != nil || len(args) != 1 {
			t.Error("invalid ACK")
		}
	})}
	params, _ := json.Marshal(encode([]any{"received"}))
	a.receive(applicationFrame{Method: "event/ack", User: "bob", AckID: "ack", Params: params})
	if called != 0 || a.acks["ack"] == nil {
		t.Fatal("another user consumed ACK")
	}
	a.receive(applicationFrame{Method: "event/ack", User: "alice", AckID: "ack", Params: params})
	if called != 1 || len(a.acks) != 0 {
		t.Fatal("owner ACK not consumed exactly once")
	}
}

func TestApplicationOverloadPreservesAckAndEventFailureChannels(t *testing.T) {
	for _, requestID := range []string{"request", ""} {
		t.Run(fmt.Sprintf("ack=%t", requestID != ""), func(t *testing.T) {
			a := &applicationConnection{ctx: context.Background(), out: make(chan []byte, 1), users: map[string]*applicationUser{}, pending: map[string]bool{}, slots: make(chan struct{}, 128)}
			for i := 0; i < cap(a.slots); i++ {
				a.slots <- struct{}{}
			}
			params, _ := json.Marshal(map[string]any{"event": "session:subscribe", "args": encode([]any{map[string]any{"session_id": "session", "mode": "status"}})})
			a.receive(applicationFrame{ID: requestID, User: "alice", Method: "socket/event", Params: params})
			var result applicationFrame
			select {
			case raw := <-a.out:
				if err := json.Unmarshal(raw, &result); err != nil {
					t.Fatal(err)
				}
			default:
				t.Fatal("overloaded event was dropped without notification")
			}
			if result.User != "alice" {
				t.Fatal("failure crossed users")
			}
			if requestID != "" {
				if result.ID != requestID || result.Error == nil || result.Error.Code != "busy" {
					t.Fatalf("invalid ACK: %+v", result)
				}
			} else {
				if result.Event != "system:error" || result.Args == nil {
					t.Fatalf("invalid event: %+v", result)
				}
				values, err := decode(*result.Args)
				if err != nil || values.([]any)[0].(map[string]any)["code"] != "busy" {
					t.Fatalf("invalid failure payload: %v %v", values, err)
				}
			}
			if len(a.pending) != 0 {
				t.Fatal("rejected request retained")
			}
		})
	}
}

func TestApplicationAuthenticationTimeoutCanRetryWithoutReplayingCommands(t *testing.T) {
	for _, method := range []string{"user/bind", "socket/connect", "socket/event"} {
		want := "auth_busy"
		if method == "socket/event" {
			want = "request_failed"
		}
		if got := applicationErrorCode(method, context.DeadlineExceeded); got != want {
			t.Fatalf("%s: got %s want %s", method, got, want)
		}
	}
	if got := applicationErrorCode("user/bind", auth.ErrUnauthorized); got != "unauthorized" {
		t.Fatal("invalid credentials became retryable")
	}
}
