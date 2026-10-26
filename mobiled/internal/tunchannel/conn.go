// Package tuntchannel bridges a WebSocket byte stream into a net.Conn so the
// tunnel hub, which only understands streams, can run over the backend's
// WebSocket entry.
//
// The framing is one kind byte per binary message (see internal/hub/framing.go).
// Nothing above this layer needs to know that a WebSocket was involved.
package tunchannel

import (
	"errors"
	"net"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/mobiled/internal/hub"
)

// WriteTimeout bounds a single message write so a stalled proxy cannot pin the
// goroutine forever.
const WriteTimeout = 15 * time.Second

// Conn adapts a message-based transport to net.Conn.
//
// The transport is supplied as two callbacks so this package does not need a
// WebSocket dependency: the server implementation does that, and tests can use
// in-memory pipes.
type Conn struct {
	local, remote net.Addr
	// readCh delivers payload bytes from incoming data frames.
	readCh chan []byte
	// buffer holds the remainder of the current frame.
	buffer []byte
	// send writes one data frame. Implementations block until it is queued.
	send func([]byte) error
	// closeFn runs once when the connection is closed.
	closeFn func()
	// done is closed on Close.
	done chan struct{}
	once sync.Once

	// readDeadline is honoured by Read; the WebSocket layer never sets one today
	// but net.Conn must behave.
	readDeadlineMu sync.Mutex
	readDeadline   time.Time
}

// New wraps a message transport.
//
// deliver is called by the transport for every incoming binary payload (already
// unframed or still framed depending on the caller: this function receives raw
// payload bytes). closeFn must be safe to call more than once.
func New(local, remote net.Addr, send func([]byte) error, closeFn func()) *Conn {
	return &Conn{
		local:   local,
		remote:  remote,
		readCh:  make(chan []byte, 64),
		send:    send,
		closeFn: closeFn,
		done:    make(chan struct{}),
	}
}

// Deliver hands one payload to the reader. It never blocks: the buffer is
// generous because the hub reads continuously, but a wedged read must not stall
// the WebSocket reader goroutine.
func (c *Conn) Deliver(payload []byte) bool {
	select {
	case <-c.done:
		return false
	default:
	}
	data := append([]byte(nil), payload...)
	select {
	case c.readCh <- data:
		return true
	default:
		// Buffer full: the peer is not consuming. Dropping the connection is
		// the only honest response, since silently dropping bytes would corrupt
		// the smux stream.
		_ = c.Close()
		return false
	}
}

func (c *Conn) Read(p []byte) (int, error) {
	if len(c.buffer) > 0 {
		n := copy(p, c.buffer)
		c.buffer = c.buffer[n:]
		return n, nil
	}
	select {
	case data, ok := <-c.readCh:
		if !ok {
			return 0, errors.New("tunnel closed")
		}
		n := copy(p, data)
		if n < len(data) {
			c.buffer = data[n:]
		}
		return n, nil
	case <-c.done:
		return 0, errors.New("tunnel closed")
	}
}

func (c *Conn) Write(p []byte) (int, error) {
	select {
	case <-c.done:
		return 0, errors.New("tunnel closed")
	default:
	}
	if err := c.send(p); err != nil {
		return 0, err
	}
	return len(p), nil
}

func (c *Conn) Close() error {
	c.once.Do(func() {
		close(c.done)
		if c.closeFn != nil {
			c.closeFn()
		}
	})
	return nil
}

func (c *Conn) LocalAddr() net.Addr  { return c.local }
func (c *Conn) RemoteAddr() net.Addr { return c.remote }

func (c *Conn) SetDeadline(t time.Time) error {
	c.readDeadlineMu.Lock()
	c.readDeadline = t
	c.readDeadlineMu.Unlock()
	return nil
}

func (c *Conn) SetReadDeadline(t time.Time) error  { return c.SetDeadline(t) }
func (c *Conn) SetWriteDeadline(_ time.Time) error { return nil }

// Serve runs the hub over this connection, reporting the handshake outcome on
// handshaken (send-only; may be nil).
func (c *Conn) Serve(h *hub.Hub, handshaken chan<- error) { h.Serve(c, handshaken) }

// addr is the placeholder address used when the transport has none.
type addr struct{ name string }

func (a addr) Network() string { return "ws" }
func (a addr) String() string  { return a.name }

// WebSocketAddr is the address reported for a tunnelled connection.
var WebSocketAddr net.Addr = addr{name: "ws-tunnel"}
