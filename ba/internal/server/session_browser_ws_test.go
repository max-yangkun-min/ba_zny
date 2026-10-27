package server

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/gorilla/websocket"
)

func dialBrowser(t *testing.T, f *browserFixture, query string) *websocket.Conn {
	t.Helper()
	address := "ws" + strings.TrimPrefix(f.server.URL, "http") + "/api/sessions/owned/browser/stream?" + query
	conn, response, err := (&websocket.Dialer{HandshakeTimeout: 3 * time.Second}).Dial(address, http.Header{"Origin": {"https://pa.example"}, "Cookie": {"platform-cookie=private"}})
	if response != nil && response.Body != nil {
		response.Body.Close()
	}
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	return conn
}
func TestBrowserWebSocketForwardsFramesAndTrustedQuery(t *testing.T) {
	closed := make(chan struct{})
	f := newBrowserFixture(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/stream" || r.URL.Query().Get("session") != "owned" || len(r.URL.Query()["session"]) != 1 || r.URL.Query().Get("token") != "" || r.URL.Query().Get("quality") != "high" {
			t.Errorf("query %s", r.URL)
		}
		if r.Header.Get("Cookie") != "" || r.Header.Get("Authorization") != "Bearer bss-secret" || r.Header.Get("X-Browserd-Token") != "browser-secret" {
			t.Errorf("headers %v", r.Header)
		}
		upstream, err := (&websocket.Upgrader{}).Upgrade(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		defer close(closed)
		defer upstream.Close()
		for {
			kind, message, err := upstream.ReadMessage()
			if err != nil {
				return
			}
			if err = upstream.WriteMessage(kind, message); err != nil {
				return
			}
		}
	})
	conn := dialBrowser(t, f, "token=owner&session=foreign&session=another&quality=high")
	for _, tc := range []struct {
		kind int
		data []byte
	}{{websocket.TextMessage, []byte("中文控制")}, {websocket.BinaryMessage, bytes.Repeat([]byte{0, 1, 2, 255}, 512*1024)}} {
		if err := conn.WriteMessage(tc.kind, tc.data); err != nil {
			t.Fatal(err)
		}
		kind, data, err := conn.ReadMessage()
		if err != nil || kind != tc.kind || !bytes.Equal(data, tc.data) {
			t.Fatalf("frame kind=%d bytes=%d err=%v", kind, len(data), err)
		}
	}
	conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(1000, "done"), time.Now().Add(time.Second))
	conn.Close()
	select {
	case <-closed:
	case <-time.After(3 * time.Second):
		t.Fatal("upstream remained open after client disconnect")
	}
}
func TestBrowserWebSocketRecoverySendsRealCloseFrames(t *testing.T) {
	for _, tc := range []struct {
		name                      string
		dormant, healed, timedOut bool
		code, connections         int
	}{
		{name: "dormant-timeout", dormant: true, timedOut: true, code: 1013},
		{name: "connect-timeout", timedOut: true, code: 1013, connections: 1},
		{name: "connect-failed", code: 1011, connections: 1},
		{name: "retry-failed", healed: true, code: 1011, connections: 2},
		{name: "retry-success", healed: true, connections: 2},
		{name: "dormant-success", dormant: true, healed: true, connections: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls, heals atomic.Int32
			f := newBrowserFixture(t, func(w http.ResponseWriter, r *http.Request) {
				count := calls.Add(1)
				if tc.code != 0 || (!tc.dormant && count == 1) {
					http.Error(w, "forbidden", 403)
					return
				}
				conn, err := (&websocket.Upgrader{}).Upgrade(w, r, nil)
				if err != nil {
					t.Error(err)
					return
				}
				defer conn.Close()
				conn.WriteMessage(websocket.TextMessage, []byte("ready"))
				conn.ReadMessage()
			})
			resolve := f.handler.resolve
			f.handler.resolve = func(ctx context.Context, user string) (browserTarget, error) {
				if tc.dormant && heals.Load() == 0 {
					return browserTarget{}, &browserProbeError{410, "浏览器已休眠"}
				}
				return resolve(ctx, user)
			}
			f.handler.heal = func(context.Context, serverapi.Lookup) (serverapi.BrowserHealResult, error) {
				heals.Add(1)
				return serverapi.BrowserHealResult{Healed: tc.healed, TimedOut: tc.timedOut}, nil
			}
			conn := dialBrowser(t, f, "token=owner")
			_, data, err := conn.ReadMessage()
			if tc.code == 0 {
				if err != nil || string(data) != "ready" {
					t.Fatalf("reconnect %q %v", data, err)
				}
			} else if !websocket.IsCloseError(err, tc.code) {
				t.Fatalf("wanted close %d, got %v", tc.code, err)
			}
			if calls.Load() != int32(tc.connections) || heals.Load() != 1 {
				t.Fatalf("connections=%d heals=%d", calls.Load(), heals.Load())
			}
		})
	}
}
func TestBrowserStreamURLKeepsHTTPSAndDropsEveryClientIdentity(t *testing.T) {
	request, _ := url.Parse("https://ba.example/stream?session=other&token=private&quality=high&session=last&token=second")
	actual, _ := url.Parse(browserStreamURL("https://bss.example/api/mirror/browser/u", request) + url.Values{"session": {"owned"}}.Encode())
	if actual.Scheme != "wss" || actual.Query().Get("token") != "" || len(actual.Query()["session"]) != 1 || actual.Query().Get("session") != "owned" || actual.Query().Get("quality") != "high" {
		t.Fatalf("URL %s", actual)
	}
}

func TestBrowserStreamCancellationAndUpstreamCloseDrainBothDirections(t *testing.T) {
	for _, cancelRoute := range []bool{false, true} {
		name := "upstream-close"
		if cancelRoute {
			name = "route-cancellation"
		}
		t.Run(name, func(t *testing.T) {
			pair := func() (*websocket.Conn, *websocket.Conn) {
				accepted := make(chan *websocket.Conn, 1)
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					conn, err := (&websocket.Upgrader{}).Upgrade(w, r, nil)
					if err != nil {
						t.Error(err)
						return
					}
					accepted <- conn
				}))
				t.Cleanup(server.Close)
				peer, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http"), nil)
				if err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { peer.Close() })
				return peer, <-accepted
			}
			client, front := pair()
			remote, upstream := pair()
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			done := make(chan struct{})
			go func() {
				pumpBrowserStream(ctx, front, upstream)
				close(done)
			}()
			if cancelRoute {
				cancel()
			} else {
				remote.Close()
			}
			select {
			case <-done:
			case <-time.After(3 * time.Second):
				t.Fatal("pump did not drain both directions")
			}
			for _, peer := range []*websocket.Conn{client, remote} {
				peer.SetReadDeadline(time.Now().Add(time.Second))
				if _, _, err := peer.ReadMessage(); err == nil {
					t.Fatal("peer remained connected")
				}
			}
		})
	}
}
