// Package hub is the server side of the phone tunnel: it accepts phones dialling
// out from behind NAT and republishes each one on a local TCP port that the
// container's adb client can use.
//
// This is the same multiplexing model as the mobile_exp prototype's
// relay-tunnel/hub, with two product changes:
//
//   - a device slot is keyed by the phone's serial number, not by its model
//     name. The prototype keyed on Build.MODEL, so two phones of the same model
//     replaced each other.
//   - ports are allocated from a range that does not collide with the other
//     services inside a sandbox.
//
// The multiplexing itself is not optional. adb opens one long-lived device
// channel plus a new connection per command, so a single-stream tunnel would
// have the later connections steal the tunnel and leave the device offline.
package hub

import (
	"bufio"
	"crypto/subtle"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"sort"
	"sync"
	"time"

	"github.com/xtaci/smux"
)

// Config is the hub's runtime configuration.
type Config struct {
	// Secret is the service token backend hands to the hub on every connection.
	// An empty secret rejects everything: a hub without a credential would let
	// anything on the container network publish a fake phone.
	Secret string
	// PortBase is the first local port handed to a device.
	PortBase int
	// PortSpan is how many ports may be in use at once.
	PortSpan int
	// OnUp and OnDown tell the caller a device slot opened or closed, so the
	// adb client can be pointed at (or detached from) the port. Called without
	// the hub lock held.
	OnUp   func(Device)
	OnDown func(Device)
	// ProbeInterval overrides how often a quiet tunnel is checked for liveness.
	// Zero means ProbeInterval.
	ProbeInterval time.Duration
}

const (
	// KeepAliveInterval is how often the hub pings an idle phone.
	KeepAliveInterval = 15 * time.Second
	// ProbeInterval is how often a quiet tunnel proves the phone is still
	// there. Above KeepAliveInterval on purpose: a live phone answers smux's
	// keepalive every 15s, so probing faster would only add traffic.
	ProbeInterval = 20 * time.Second
	// KeepAliveTimeout is how long a silent phone is tolerated: three missed
	// pings. It also bounds the read timeout wrapper, so a phone that only
	// answers pings is never mistaken for a dead one.
	KeepAliveTimeout = 45 * time.Second
)

// Device is one connected phone.
type Device struct {
	// Serial is the phone's ro.serialno. It is the slot key, so a phone that
	// drops and reconnects keeps its slot instead of appearing twice.
	Serial string
	// Name is the human-readable label reported by the app ("Pixel 8").
	Name string
	// Addr is the loopback TCP address the adb client connects to.
	Addr string
	// Model and AndroidVersion are informational, shown to the user.
	Model          string
	AndroidVersion string
	ConnectedAt    time.Time
	LastSeen       time.Time

	sess *smux.Session
	conn io.Closer
}

// Hub owns every live device session and the listeners they are published on.
type Hub struct {
	cfg Config

	mu sync.Mutex
	// devices is keyed by serial.
	devices map[string]*deviceEntry
	// usedPorts records what has been handed out, so a reconnect does not
	// collide with a port still held by a device that has not been reaped yet.
	usedPorts map[int]bool
	// order preserves first-seen order for stable port assignment and listing.
	order []string

	wg    sync.WaitGroup
	close sync.Once
}

type deviceEntry struct {
	info *Device
	// ln accepts adb clients for this device.
	ln net.Listener
	// closed is set when the agent goes away; the listener is closed right
	// after so a stale port never keeps accepting.
	closed bool
}

// New creates a hub. Serve starts it.
func New(cfg Config) *Hub {
	if cfg.PortBase == 0 {
		cfg.PortBase = 6411
	}
	if cfg.PortSpan == 0 {
		cfg.PortSpan = 200
	}
	return &Hub{
		cfg:       cfg,
		devices:   make(map[string]*deviceEntry),
		usedPorts: make(map[int]bool),
	}
}

// Handshaken is closed as soon as Serve has finished the handshake and the
// device slot is in place (or the handshake failed). Callers use it to report
// "accepted" to their peer instead of guessing.
//
// Serve itself runs one tunnel connection to completion and blocks until it ends.
//
// The caller (the HTTP/WebSocket layer) owns the listener and framing; the hub
// only cares about the byte stream, which is why a plain net.Conn is enough for
// both the WebSocket path and a direct TCP dial used in local development.
//
// It returns only after the handshake and the device slot are done, or
// immediately if either failed, so a caller that wants to report "accepted" and
// then keep pumping can check Closed.
func (h *Hub) Serve(conn net.Conn, handshaken chan<- error) {
	h.accept(conn, handshaken)
}

// accept performs the handshake, opens the smux session and waits for the end.
func (h *Hub) accept(conn net.Conn, handshaken chan<- error) {
	h.wg.Add(1)
	defer h.wg.Done()

	br := bufio.NewReader(conn)
	_ = conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	hello, err := readHello(br)
	if err != nil {
		log.Printf("hub: bad hello: %v", err)
		_ = writeReply(conn, false, "bad hello")
		_ = conn.Close()
		report(handshaken, err)
		return
	}
	_ = conn.SetReadDeadline(time.Time{})

	if h.cfg.Secret == "" ||
		subtle.ConstantTimeCompare([]byte(hello.Secret), []byte(h.cfg.Secret)) != 1 {
		// Never log the presented secret, only the fact that it was rejected.
		log.Printf("hub: rejected device %q: bad token", hello.Serial)
		_ = writeReply(conn, false, "bad token")
		_ = conn.Close()
		report(handshaken, errors.New("bad token"))
		return
	}
	if hello.Serial == "" {
		_ = writeReply(conn, false, "missing serial")
		_ = conn.Close()
		report(handshaken, errors.New("missing serial"))
		return
	}
	// The verdict goes out *before* smux is created. smux writes keepalive
	// frames as soon as the session exists, and the phone treats the first frame
	// after its hello as the verdict — so building the session first meant the
	// phone read a NOP frame as "ok" and then choked on the real reply while
	// parsing it as smux. The E2E run against a real phone found this; the unit
	// tests could not, because they never had two writers on one stream.
	if err := writeReply(conn, true, ""); err != nil {
		_ = conn.Close()
		report(handshaken, err)
		return
	}
	if handshaken != nil {
		handshaken <- nil
		handshaken = nil
	}

	// smux must start from the buffered reader: it may already hold stream
	// bytes that arrived right behind the handshake reply.
	smuxCfg := smux.DefaultConfig()
	smuxCfg.KeepAliveInterval = KeepAliveInterval
	smuxCfg.KeepAliveTimeout = KeepAliveTimeout
	sess, err := smux.Server(bufferedConn{Conn: conn, r: br}, smuxCfg)
	if err != nil {
		log.Printf("hub: smux server for %q: %v", hello.Serial, err)
		_ = conn.Close()
		report(handshaken, err)
		return
	}

	device, err := h.install(hello, sess, conn)
	if err != nil {
		log.Printf("hub: install %q: %v", hello.Serial, err)
		_ = sess.Close()
		_ = conn.Close()
		report(handshaken, err)
		return
	}

	log.Printf("hub: device %q online at %s", device.Serial, device.Addr)
	if h.cfg.OnUp != nil {
		go h.cfg.OnUp(*device)
	}

	awaitTunnelEnd(sess, conn, h.cfg.ProbeInterval, hello.Serial)
	log.Printf("hub: device %q offline", device.Serial)
	h.remove(hello.Serial, sess)
	_ = sess.Close()
	_ = conn.Close()
}

// report delivers a handshake failure without blocking when nobody listens.
func report(ch chan<- error, err error) {
	if ch == nil {
		return
	}
	select {
	case ch <- err:
	default:
	}
}

// awaitTunnelEnd blocks until the phone is gone.
//
// A dead phone has to be noticed by us, not by smux. smux surfaces a clean
// shutdown through CloseChan, but a handset that loses network never sends one:
// its recvLoop just fails and stops, leaving IsClosed false and every stream
// blocked forever. Waiting on CloseChan alone leaves the device listed as online
// for good. The signals that do work are the transport erroring out and the
// session refusing to open a stream.
func awaitTunnelEnd(sess *smux.Session, conn net.Conn, probe time.Duration, serial string) {
	if probe <= 0 {
		probe = ProbeInterval
	}
	// NOTE: do not read from conn here. smux owns that socket and its own recvLoop
	// is the only reader; a second reader steals frames from it and every stream
	// silently dies on the first byte. Liveness is probed with OpenStream alone —
	// that covers a clean shutdown (CloseChan) and a dead socket (OpenStream fails
	// once smux's recvLoop reports the read error).
	_ = conn

	ticker := time.NewTicker(probe)
	defer ticker.Stop()
	for {
		select {
		case <-sess.CloseChan():
			return
		case <-ticker.C:
			// Sending a SYN through the tunnel is the probe. A live phone
			// answers it with nothing until we write, so the stream is closed
			// immediately: the phone's adbd never sees a connection it did not
			// make. A dead one fails here instead of hanging forever.
			stream, err := sess.OpenStream()
			if err != nil {
				log.Printf("hub: device %q unreachable: %v", serial, err)
				return
			}
			_ = stream.Close()
		}
	}
}

// Devices returns a snapshot ordered by first-seen time.
func (h *Hub) Devices() []Device {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := make([]Device, 0, len(h.devices))
	seen := make(map[string]bool, len(h.devices))
	for _, serial := range h.order {
		if e, ok := h.devices[serial]; ok && !e.closed {
			out = append(out, *e.info)
			seen[serial] = true
		}
	}
	// Anything installed but not in order (should not happen) still gets listed.
	rest := make([]Device, 0)
	for serial, e := range h.devices {
		if !e.closed && !seen[serial] {
			rest = append(rest, *e.info)
		}
	}
	sort.Slice(rest, func(i, j int) bool { return rest[i].Serial < rest[j].Serial })
	return append(out, rest...)
}

// Lookup returns one device by serial.
func (h *Hub) Lookup(serial string) (Device, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	e, ok := h.devices[serial]
	if !ok || e.closed {
		return Device{}, false
	}
	return *e.info, true
}

// install registers a session and opens its adb-facing listener.
//
// A device that reconnects replaces its previous entry in place and reuses the
// port, so anything already holding an adb connection to the old address
// reconnects to the same place.
func (h *Hub) install(hello Hello, sess *smux.Session, conn net.Conn) (*Device, error) {
	h.mu.Lock()
	if old, ok := h.devices[hello.Serial]; ok {
		old.closed = true
		if old.ln != nil {
			_ = old.ln.Close()
		}
		// 端口也要还回池子，否则同一台手机重连时会一路往后挪（6433 →
		// 6434 → …），而 adb 里旧地址还留着，智能体就能看到同一台手机出现
		// 好几次，"哪一台是当前在线的"永远说不清。
		h.releasePortLocked(old.info.Addr)
		delete(h.devices, hello.Serial)
	}
	port, err := h.allocPortLockedFor(hello.Serial)
	if err != nil {
		h.mu.Unlock()
		return nil, err
	}
	h.usedPorts[port] = true
	h.mu.Unlock()

	addr := fmt.Sprintf("127.0.0.1:%d", port)
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		h.mu.Lock()
		delete(h.usedPorts, port)
		h.mu.Unlock()
		return nil, fmt.Errorf("listen %s: %w", addr, err)
	}

	now := time.Now()
	info := &Device{
		Serial:         hello.Serial,
		Name:           hello.Name,
		Addr:           addr,
		Model:          hello.Model,
		AndroidVersion: hello.AndroidVersion,
		ConnectedAt:    now,
		LastSeen:       now,
		sess:           sess,
		conn:           conn,
	}
	entry := &deviceEntry{info: info, ln: ln}

	h.mu.Lock()
	if _, exists := h.devices[hello.Serial]; !exists {
		h.order = append(h.order, hello.Serial)
	}
	h.devices[hello.Serial] = entry
	h.mu.Unlock()

	h.wg.Add(1)
	go func() {
		defer h.wg.Done()
		h.acceptClients(entry, ln)
	}()
	return info, nil
}

// allocPortLockedFor picks a port for serial, preferring the one it had before.
//
// 端口稳定对调用方很重要：智能体和用户记的是 `adb -s 127.0.0.1:6411`，如果
// 每次重连都换一个号，记下来的地址就失效了，而 adb 里还会留下一串离线设备。
// 先按序列号推导一个起点，占用冲突再往后找——同一台手机因此几乎总是落回
// 同一个端口，不同手机也不会互相踩。
func (h *Hub) allocPortLockedFor(serial string) (int, error) {
	span := h.cfg.PortSpan
	if span <= 0 {
		return 0, fmt.Errorf("no device port configured")
	}
	start := h.cfg.PortBase + int(fnv32(serial)%uint32(span))
	for i := 0; i < span; i++ {
		p := h.cfg.PortBase + (start-h.cfg.PortBase+i)%span
		if !h.usedPorts[p] {
			return p, nil
		}
	}
	return 0, fmt.Errorf("no free device port in %d..%d", h.cfg.PortBase, h.cfg.PortBase+span)
}

// fnv32 is a small stable hash: the port must not depend on Go's map iteration
// order or on when the process started, only on the serial.
func fnv32(s string) uint32 {
	var h uint32 = 2166136261
	for i := 0; i < len(s); i++ {
		h ^= uint32(s[i])
		h *= 16777619
	}
	return h
}

// allocPortLocked finds the next free port in the configured range.
func (h *Hub) allocPortLocked() (int, error) {
	for p := h.cfg.PortBase; p < h.cfg.PortBase+h.cfg.PortSpan; p++ {
		if h.usedPorts[p] {
			continue
		}
		return p, nil
	}
	return 0, fmt.Errorf("no free device port in %d..%d", h.cfg.PortBase, h.cfg.PortBase+h.cfg.PortSpan)
}

// releasePortLocked returns a port to the pool.
func (h *Hub) releasePortLocked(addr string) {
	var port int
	if _, err := fmt.Sscanf(addr, "127.0.0.1:%d", &port); err == nil {
		delete(h.usedPorts, port)
	}
}

// remove tears a device down, but only if the session going away is still the
// current one: a reconnect installs a fresh session under the same serial.
func (h *Hub) remove(serial string, sess *smux.Session) {
	h.mu.Lock()
	e, ok := h.devices[serial]
	if !ok || e.info.sess != sess {
		h.mu.Unlock()
		return
	}
	e.closed = true
	if e.ln != nil {
		_ = e.ln.Close()
	}
	h.releasePortLocked(e.info.Addr)
	deleted := *e.info
	delete(h.devices, serial)
	h.order = removeString(h.order, serial)
	h.mu.Unlock()

	if h.cfg.OnDown != nil {
		h.cfg.OnDown(deleted)
	}
}

// CloseAll drops every device; used at shutdown.
func (h *Hub) CloseAll() {
	h.close.Do(func() {
		h.mu.Lock()
		entries := make([]*deviceEntry, 0, len(h.devices))
		for serial, e := range h.devices {
			e.closed = true
			if e.ln != nil {
				_ = e.ln.Close()
			}
			entries = append(entries, e)
			delete(h.devices, serial)
		}
		h.order = nil
		h.usedPorts = make(map[int]bool)
		h.mu.Unlock()
		for _, e := range entries {
			if e.info.sess != nil {
				_ = e.info.sess.Close()
			}
		}
		h.wg.Wait()
	})
}

// acceptClients serves adb connections for one device.
func (h *Hub) acceptClients(entry *deviceEntry, ln net.Listener) {
	for {
		client, err := ln.Accept()
		if err == nil {
			log.Printf("hub: accepted adb client for %q from %s", entry.info.Serial, client.RemoteAddr())
		}
		if err != nil {
			if errors.Is(err, net.ErrClosed) {
				return
			}
			log.Printf("hub: accept adb client for %q: %v", entry.info.Serial, err)
			continue
		}
		go h.handleClient(entry, client)
	}
}

// handleClient opens a fresh smux stream per adb connection.
func (h *Hub) handleClient(entry *deviceEntry, client net.Conn) {
	sess := entry.info.sess
	if sess == nil || sess.IsClosed() {
		_ = client.Close()
		return
	}
	stream, err := sess.OpenStream()
	if err != nil {
		log.Printf("hub: open stream for %s: %v", client.RemoteAddr(), err)
		// The session looked usable but its socket is gone: smux only notices
		// after the keepalive interval, and until then every OpenStream writes
		// into a dead connection.
		h.remove(entry.info.Serial, sess)
		_ = sess.Close()
		_ = client.Close()
		return
	}
	entry.info.LastSeen = time.Now()
	Splice(client, stream)
}

// Splice copies both directions until either side ends.
func Splice(a, b io.ReadWriteCloser) {
	done := make(chan struct{}, 2)
	go func() { _, _ = io.Copy(a, b); done <- struct{}{} }()
	go func() { _, _ = io.Copy(b, a); done <- struct{}{} }()
	<-done
	_ = a.Close()
	_ = b.Close()
}

func removeString(values []string, target string) []string {
	out := values[:0]
	for _, v := range values {
		if v != target {
			out = append(out, v)
		}
	}
	return out
}

// bufferedConn presents a net.Conn whose reads go through a bufio.Reader.
//
// The handshake and smux share one socket: smux must consume the bytes bufio
// already pulled off the wire, otherwise the first stream frames are lost.
type bufferedConn struct {
	net.Conn
	r *bufio.Reader
}

func (c bufferedConn) Read(p []byte) (int, error) { return c.r.Read(p) }
