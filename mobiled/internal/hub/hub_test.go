package hub

import (
	"bufio"
	"fmt"
	"net"
	"testing"
	"time"

	"github.com/xtaci/smux"
)

// newTunnel builds one side of an in-memory tunnel: a client conn plus the
// server-side conn, both already past the hello exchange.
func newTunnel(t *testing.T) (client net.Conn, server net.Conn) {
	t.Helper()
	serverSide, clientSide := net.Pipe()
	t.Cleanup(func() {
		_ = serverSide.Close()
		_ = clientSide.Close()
	})
	return clientSide, serverSide
}

// newBufReader wraps a conn so the hello and smux share one buffered reader.
func newBufReader(conn net.Conn) *bufio.Reader { return bufio.NewReader(conn) }

func TestAllocPortSkipsUsed(t *testing.T) {
	h := New(Config{PortBase: 6411, PortSpan: 3})
	h.usedPorts[6411] = true
	h.usedPorts[6412] = true
	port, err := h.allocPortLocked()
	if err != nil {
		t.Fatalf("alloc: %v", err)
	}
	if port != 6413 {
		t.Fatalf("want 6413, got %d", port)
	}
	h.usedPorts[6413] = true
	if _, err := h.allocPortLocked(); err == nil {
		t.Fatalf("expected exhaustion error")
	}
}

func TestReleasePort(t *testing.T) {
	h := New(Config{PortBase: 6411})
	h.usedPorts[6411] = true
	h.releasePortLocked("127.0.0.1:6411")
	if h.usedPorts[6411] {
		t.Fatalf("port not released")
	}
}

func TestDecodeFrame(t *testing.T) {
	if kind, payload := DecodeFrame(nil); kind != FrameKeepAlive || payload != nil {
		t.Fatalf("empty message should decode as keepalive, got kind=%d payload=%v", kind, payload)
	}
	frame := EncodeFrame(FrameData, []byte("abc"))
	kind, payload := DecodeFrame(frame)
	if kind != FrameData || string(payload) != "abc" {
		t.Fatalf("round trip failed: kind=%d payload=%q", kind, payload)
	}
	if kind, _ := DecodeFrame(EncodeFrame(FrameKeepAlive, nil)); kind != FrameKeepAlive {
		t.Fatalf("keepalive round trip failed")
	}
}

func TestRemoveString(t *testing.T) {
	got := removeString([]string{"a", "b", "c"}, "b")
	if len(got) != 2 || got[0] != "a" || got[1] != "c" {
		t.Fatalf("unexpected %v", got)
	}
}

// TestServeRegistersAndDropsDevice exercises the whole tunnel lifecycle over an
// in-memory pipe: hello, smux handshake, device slot, reconnect reuse, teardown.
func TestServeRegistersAndDropsDevice(t *testing.T) {
	up := make(chan Device, 4)
	down := make(chan Device, 4)

	h := New(Config{
		Secret:        "tok",
		PortBase:      16411,
		PortSpan:      5,
		ProbeInterval: 100 * time.Millisecond,
		OnUp:          func(d Device) { up <- d },
		OnDown:        func(d Device) { down <- d },
	})

	client, server := newTunnel(t)
	go h.Serve(server, nil)

	br := newBufReader(client)
	if err := SendHello(client, br, Hello{Secret: "tok", Serial: "SN1", Name: "Pixel 8"}); err != nil {
		t.Fatalf("hello: %v", err)
	}
	sess, err := smux.Client(bufferedConn{Conn: client, r: br}, nil)
	if err != nil {
		t.Fatalf("smux client: %v", err)
	}

	select {
	case d := <-up:
		if d.Serial != "SN1" || d.Addr == "" {
			t.Fatalf("unexpected device %+v", d)
		}
		if _, ok := h.Lookup("SN1"); !ok {
			t.Fatalf("device not registered")
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("device never came up")
	}

	// The published port must accept an adb-side connection and forward it to
	// the phone over a fresh smux stream.
	dev, _ := h.Lookup("SN1")
	accepted := make(chan []byte, 1)
	go func() {
		stream, err := sess.AcceptStream()
		if err != nil {
			return
		}
		defer stream.Close()
		buf := make([]byte, 4)
		n, _ := stream.Read(buf)
		accepted <- buf[:n]
		_, _ = stream.Write([]byte("pong"))
	}()
	adbConn, err := net.DialTimeout("tcp", dev.Addr, 2*time.Second)
	if err != nil {
		t.Fatalf("dial published port: %v", err)
	}
	if _, err := adbConn.Write([]byte("ping")); err != nil {
		t.Fatalf("write: %v", err)
	}
	select {
	case got := <-accepted:
		if string(got) != "ping" {
			t.Fatalf("tunnel carried %q", got)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("adb side never reached the phone")
	}
	_ = adbConn.Close()

	// Closing the transport must drop the slot and free the port. A phone that
	// loses network never sends a FIN, which is why the hub wraps the conn in
	// WatchCloser; net.Pipe has the same property (no EOF unless closed), so the
	// read timeout is what has to notice.
	_ = client.Close()
	select {
	case d := <-down:
		if d.Serial != "SN1" {
			t.Fatalf("unexpected down %+v", d)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("device never went down")
	}
	if _, ok := h.Lookup("SN1"); ok {
		t.Fatalf("device still registered after disconnect")
	}
}

func TestServeRejectsBadToken(t *testing.T) {
	h := New(Config{Secret: "tok", PortBase: 16511, PortSpan: 2})
	client, server := newTunnel(t)
	go h.Serve(server, nil)

	br := newBufReader(client)
	err := SendHello(client, br, Hello{Secret: "wrong", Serial: "SN2"})
	if err == nil {
		t.Fatalf("expected rejection")
	}
	if _, ok := h.Lookup("SN2"); ok {
		t.Fatalf("device registered despite bad token")
	}
}

func TestServeRejectsEmptySecret(t *testing.T) {
	h := New(Config{Secret: "", PortBase: 16611, PortSpan: 2})
	client, server := newTunnel(t)
	go h.Serve(server, nil)

	br := newBufReader(client)
	if err := SendHello(client, br, Hello{Secret: "", Serial: "SN3"}); err == nil {
		t.Fatalf("an unconfigured hub must reject everything")
	}
}

// TestHandshakeVerdictIsReported covers the WebSocket path's requirement: the
// caller must learn whether the tunnel was accepted *before* it starts relaying
// bytes, otherwise a rejected phone hangs until its own timeout.
func TestHandshakeVerdictIsReported(t *testing.T) {
	h := New(Config{Secret: "tok", PortBase: 17011, PortSpan: 2})
	client, server := newTunnel(t)
	verdicts := make(chan error, 1)
	go h.Serve(server, verdicts)

	br := newBufReader(client)
	go func() {
		_ = SendHello(client, br, Hello{Secret: "tok", Serial: "SN9"})
	}()

	select {
	case err := <-verdicts:
		if err != nil {
			t.Fatalf("a valid hello should be accepted, got %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("handshake verdict never arrived")
	}

	rejected := New(Config{Secret: "tok", PortBase: 17111, PortSpan: 2})
	badClient, badServer := newTunnel(t)
	badVerdicts := make(chan error, 1)
	go rejected.Serve(badServer, badVerdicts)
	badBr := newBufReader(badClient)
	go func() {
		_ = SendHello(badClient, badBr, Hello{Secret: "nope", Serial: "SN9"})
	}()

	select {
	case err := <-badVerdicts:
		if err == nil {
			t.Fatalf("a bad token must be reported as a failure")
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("rejection verdict never arrived")
	}
}

func TestAllocPortIsStablePerSerial(t *testing.T) {
	h := New(Config{PortBase: 6411, PortSpan: 8})
	h.mu.Lock()
	first, err := h.allocPortLockedFor("SERIAL-A")
	if err != nil {
		t.Fatalf("alloc: %v", err)
	}
	// 释放后再分配必须回到同一个号：调用方记的是 adb -s 127.0.0.1:<port>，
	// 换号会让那个地址失效，还会在 adb 里留一串离线设备。
	delete(h.usedPorts, first)
	again, err := h.allocPortLockedFor("SERIAL-A")
	if err != nil {
		t.Fatalf("realloc: %v", err)
	}
	h.mu.Unlock()
	if first != again {
		t.Fatalf("同一台手机应拿回同一个端口: %d != %d", first, again)
	}
}

func TestAllocPortSeparatesPhones(t *testing.T) {
	h := New(Config{PortBase: 6411, PortSpan: 8})
	h.mu.Lock()
	defer h.mu.Unlock()
	a, _ := h.allocPortLockedFor("SERIAL-A")
	h.usedPorts[a] = true
	b, err := h.allocPortLockedFor("SERIAL-B")
	if err != nil {
		t.Fatalf("两台手机应该各拿一个端口: %v", err)
	}
	if a == b {
		t.Fatalf("不同手机不能共用端口，都是 %d", a)
	}
}

func TestReconnectReusesTheSamePortAndDoesNotLeakTheOldOne(t *testing.T) {
	h := New(Config{PortBase: 6411, PortSpan: 8})
	serial := "SERIAL-A"

	h.mu.Lock()
	first, err := h.allocPortLockedFor(serial)
	if err != nil {
		h.mu.Unlock()
		t.Fatalf("alloc: %v", err)
	}
	h.usedPorts[first] = true
	// install() 在重连时会走到这一步：释放旧端口再重新分配。
	h.releasePortLocked(fmt.Sprintf("127.0.0.1:%d", first))
	second, err := h.allocPortLockedFor(serial)
	h.mu.Unlock()
	if err != nil {
		t.Fatalf("realloc: %v", err)
	}
	// 端口不还回去的话这里会一路往后挪，而 adb 里旧地址还留着，智能体就会
	// 看到同一台手机出现好几次。
	if first != second {
		t.Fatalf("重连应回到同一个端口: %d -> %d", first, second)
	}
}
