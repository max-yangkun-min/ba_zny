// Package websocketbin is the plain-WebSocket flavour of the tunnel.
//
// It turns a WebSocket connection into the byte stream the hub wants: this is
// the binary transport the backend entry uses, so it is the production path.
// It does not make authorization decisions - the hub decides from the hello
// frame, and the backend decides which account the tunnel belongs to.
package websocketbin

import (
	"net/http"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"github.com/blade-hq/blade-agent/mobiled/internal/hub"
	"github.com/blade-hq/blade-agent/mobiled/internal/tunchannel"
)

// Upgrader accepts the backend's upgrade.
//
// CheckOrigin is permissive on purpose: the caller is a service talking over the
// container network with a bearer token, not a browser, and the token is the
// actual guard.
var Upgrader = websocket.Upgrader{
	ReadBufferSize:  64 << 10,
	WriteBufferSize: 64 << 10,
	CheckOrigin:     func(*http.Request) bool { return true },
}

// writeWait bounds one write; a stalled reader must not pin the goroutine.
const writeWait = 15 * time.Second

// maxMessage caps a single binary message. smux frames stay far below this; the
// limit exists so a broken peer cannot make the sandbox allocate without bound.
const maxMessage = 16 << 20

// Serve runs the tunnel over an upgraded WebSocket connection and returns when
// the tunnel ends.
func Serve(conn *websocket.Conn, h *hub.Hub) {
	conn.SetReadLimit(maxMessage)

	var writeMu sync.Mutex
	send := func(payload []byte) error {
		writeMu.Lock()
		defer writeMu.Unlock()
		_ = conn.SetWriteDeadline(time.Now().Add(writeWait))
		return conn.WriteMessage(websocket.BinaryMessage, hub.EncodeFrame(hub.FrameData, payload))
	}

	tc := tunchannel.New(tunchannel.WebSocketAddr, tunchannel.WebSocketAddr, send, func() {
		_ = conn.Close()
	})

	handshaken := make(chan error, 1)
	done := make(chan struct{})
	go func() {
		tc.Serve(h, handshaken)
		close(done)
	}()

	// The read loop must be running *before* waiting for the verdict: the hub is
	// blocked reading the hello, and the hello only arrives if this loop pumps it.
	// Waiting first deadlocks — each side waits for the other, and the tunnel
	// silently times out. That is exactly what the E2E test caught.
	readDone := make(chan struct{})
	go func() {
		defer close(readDone)
		for {
			messageType, message, err := conn.ReadMessage()
			if err != nil {
				return
			}
			if messageType != websocket.BinaryMessage {
				// Text frames are heartbeats from a proxy or a mistaken client;
				// they carry no smux bytes.
				continue
			}
			kind, payload := hub.DecodeFrame(message)
			if kind == hub.FrameKeepAlive {
				continue
			}
			if !tc.Deliver(payload) {
				return
			}
		}
	}()

	// The hub writes the verdict itself (it must, before smux starts writing),
	// so this side only waits for the outcome — it must NOT send another reply.
	// A duplicate "ok" line lands in the stream after smux has taken over and the
	// phone parses it as a smux frame; the real E2E run against a phone is what
	// caught this.
	select {
	case err := <-handshaken:
		if err != nil {
			_ = tc.Close()
			<-done
			_ = conn.Close()
			return
		}
	case <-time.After(15 * time.Second):
		_ = tc.Close()
		<-done
		_ = conn.Close()
		return
	}

	<-readDone
	_ = tc.Close()
	<-done
	_ = conn.Close()
}
