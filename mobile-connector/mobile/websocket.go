package mobile

// Minimal WebSocket framing for the tunnel.
//
// Only what the tunnel needs: binary messages both ways, no fragmentation on
// send, no extensions. Client-to-server frames must be masked (RFC 6455 §5.3) —
// that is the one rule that is easy to get wrong and produces a connection which
// silently dies on the first write.

import (
	"strings"
	"bufio"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"sync"
	"time"
)

const (
	// Frame kinds, matching the sandbox-side decoder exactly.
	frameData      byte = 0
	frameKeepAlive byte = 1
)

// wsConn needs a read side and a write side, which after an HTTP upgrade are two
// different objects: the buffered body for reading, the upgraded connection for
// writing. Keeping them apart is what lets one client serve both the real
// transport and an in-process test server.
type wsConn struct {
	reader  *bufio.Reader
	writer  io.Writer
	closer  io.Closer
	writeMu sync.Mutex
}

func newWSConn(reader io.Reader, writer io.Writer, closer io.Closer) *wsConn {
	return &wsConn{reader: bufio.NewReaderSize(reader, 64*1024), writer: writer, closer: closer}
}

// write sends one binary frame carrying kind byte + payload.
func (c *wsConn) write(kind byte, payload []byte) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()

	header := make([]byte, 0, 14)
	header = append(header, 0x82) // FIN + binary

	length := len(payload) + 1
	switch {
	case length < 126:
		header = append(header, byte(length)|0x80)
	case length < 1<<16:
		header = append(header, 126|0x80, byte(length>>8), byte(length))
	default:
		header = append(header, 127|0x80)
		var size [8]byte
		binary.BigEndian.PutUint64(size[:], uint64(length))
		header = append(header, size[:]...)
	}

	var mask [4]byte
	if _, err := readRandom(mask[:]); err != nil {
		return err
	}
	header = append(header, mask[:]...)

	frame := make([]byte, 0, len(header)+length)
	frame = append(frame, header...)
	frame = append(frame, kind)
	frame = append(frame, payload...)
	maskFrom := len(header)
	for i := maskFrom; i < len(frame); i++ {
		frame[i] ^= mask[(i-maskFrom)%4]
	}
	_, err := c.writer.Write(frame)
	return err
}

// writeText sends one text frame carrying a UTF-8 JSON payload.
//
// The daemon protocol (/ws/daemon) is text-message based (server receive_text /
// send_json), unlike the smux tunnel which is binary. This is the only reason
// text frames exist in this file.
func (c *wsConn) writeText(payload []byte) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()

	header := make([]byte, 0, 14)
	header = append(header, 0x81) // FIN + text

	length := len(payload)
	switch {
	case length < 126:
		header = append(header, byte(length)|0x80)
	case length < 1<<16:
		header = append(header, 126|0x80, byte(length>>8), byte(length))
	default:
		header = append(header, 127|0x80)
		var size [8]byte
		binary.BigEndian.PutUint64(size[:], uint64(length))
		header = append(header, size[:]...)
	}

	var mask [4]byte
	if _, err := readRandom(mask[:]); err != nil {
		return err
	}
	header = append(header, mask[:]...)

	frame := make([]byte, 0, len(header)+length)
	frame = append(frame, header...)
	frame = append(frame, payload...)
	for i := len(header); i < len(frame); i++ {
		frame[i] ^= mask[(i-len(header))%4]
	}
	_, err := c.writer.Write(frame)
	return err
}

// read returns the next binary message's kind and payload.
//
// Text and control frames are handled inline: a tunnel that stopped working
// because a proxy sent a ping would be a very confusing failure.
func (c *wsConn) read() (byte, []byte, error) {
	for {
		opcode, payload, err := c.readFrame()
		if err != nil {
			return 0, nil, err
		}
		switch opcode {
		case 0x2: // binary
			if len(payload) == 0 {
				return frameKeepAlive, nil, nil
			}
			return payload[0], payload[1:], nil
		case 0x8: // close
			// The server puts the reason it refused us in this frame (e.g. the
			// sandbox tunnel port is not published). Reporting a bare EOF made
			// every refusal look like a network drop.
			return 0, nil, closeError(payload)
		case 0x9: // ping
			_ = c.writeControl(0x0A, payload) // pong
		default:
			// text / pong / continuation: nothing the tunnel needs.
			continue
		}
	}
}

// readText returns the next text message's payload (the JSON daemon messages).
//
// The daemon protocol sends text frames only (server send_json); ping/pong are
// handled inline, and an unexpected binary frame is skipped.
func (c *wsConn) readText() ([]byte, error) {
	for {
		opcode, payload, err := c.readFrame()
		if err != nil {
			return nil, err
		}
		switch opcode {
		case 0x1: // text
			return payload, nil
		case 0x8: // close
			return nil, closeError(payload)
		case 0x9: // ping
			_ = c.writeControl(0x0A, payload) // pong
		default:
			// binary / pong / continuation: not a daemon message.
			continue
		}
	}
}

// closeError turns a close frame payload into an error carrying the server's reason.
//
// Payload layout is a 2-byte big-endian status code followed by UTF-8 text.
func closeError(payload []byte) error {
	if len(payload) < 2 {
		return io.EOF
	}
	code := int(payload[0])<<8 | int(payload[1])
	reason := strings.TrimSpace(string(payload[2:]))
	if reason == "" {
		return fmt.Errorf("连接被关闭（%d）", code)
	}
	return fmt.Errorf("连接被关闭（%d）：%s", code, reason)
}

// writeControl sends a control frame (ping/pong) without the kind byte.
func (c *wsConn) writeControl(opcode byte, payload []byte) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	frame := []byte{0x80 | opcode, byte(len(payload)) | 0x80}
	var mask [4]byte
	if _, err := readRandom(mask[:]); err != nil {
		return err
	}
	frame = append(frame, mask[:]...)
	for i, b := range payload {
		frame = append(frame, b^mask[i%4])
	}
	_, err := c.writer.Write(frame)
	return err
}

func (c *wsConn) readFrame() (byte, []byte, error) {
	header := make([]byte, 2)
	if _, err := io.ReadFull(c.reader, header); err != nil {
		return 0, nil, err
	}
	opcode := header[0] & 0x0F
	masked := header[1]&0x80 != 0
	length := uint64(header[1] & 0x7F)

	switch length {
	case 126:
		ext := make([]byte, 2)
		if _, err := io.ReadFull(c.reader, ext); err != nil {
			return 0, nil, err
		}
		length = uint64(binary.BigEndian.Uint16(ext))
	case 127:
		ext := make([]byte, 8)
		if _, err := io.ReadFull(c.reader, ext); err != nil {
			return 0, nil, err
		}
		length = binary.BigEndian.Uint64(ext)
	}
	if length > 16<<20 {
		return 0, nil, fmt.Errorf("frame too large: %d", length)
	}

	var mask [4]byte
	if masked {
		if _, err := io.ReadFull(c.reader, mask[:]); err != nil {
			return 0, nil, err
		}
	}
	payload := make([]byte, length)
	if _, err := io.ReadFull(c.reader, payload); err != nil {
		return 0, nil, err
	}
	if masked {
		for i := range payload {
			payload[i] ^= mask[i%4]
		}
	}
	return opcode, payload, nil
}

func (c *wsConn) Close() error { return c.closer.Close() }

// messageStream presents the tunnel's messages as a byte stream for smux.
//
// smux wants a net.Conn but the transport delivers discrete messages; this
// adapter is the only place that difference is visible.
type messageStream struct {
	conn   *wsConn
	buffer []byte
}

func newMessageStream(conn *wsConn) *messageStream { return &messageStream{conn: conn} }

func (s *messageStream) Read(p []byte) (int, error) {
	for len(s.buffer) == 0 {
		kind, payload, err := s.conn.read()
		if err != nil {
			return 0, err
		}
		if kind == frameKeepAlive {
			continue
		}
		s.buffer = payload
	}
	n := copy(p, s.buffer)
	s.buffer = s.buffer[n:]
	return n, nil
}

func (s *messageStream) Write(p []byte) (int, error) {
	if err := s.conn.write(frameData, p); err != nil {
		return 0, err
	}
	return len(p), nil
}

// readLine reads up to and including the first newline.
//
// Only used for the handshake reply, which the tunnel service sends before any
// smux bytes start flowing.
func (s *messageStream) readLine() ([]byte, error) {
	for {
		if i := indexByte(s.buffer, '\n'); i >= 0 {
			line := s.buffer[:i]
			s.buffer = s.buffer[i+1:]
			return line, nil
		}
		kind, payload, err := s.conn.read()
		if err != nil {
			return nil, err
		}
		if kind == frameKeepAlive {
			continue
		}
		s.buffer = append(s.buffer, payload...)
	}
}

func indexByte(b []byte, target byte) int {
	for i, value := range b {
		if value == target {
			return i
		}
	}
	return -1
}

func (s *messageStream) Close() error { return s.conn.Close() }

func (s *messageStream) LocalAddr() addr  { return addr{} }
func (s *messageStream) RemoteAddr() addr { return addr{} }

func (s *messageStream) SetDeadline(deadline time.Time) error      { return nil }
func (s *messageStream) SetReadDeadline(deadline time.Time) error  { return nil }
func (s *messageStream) SetWriteDeadline(deadline time.Time) error { return nil }

// addr is the placeholder address smux needs; it never uses the value.
type addr struct{}

func (addr) Network() string { return "ws" }
func (addr) String() string  { return "phone-tunnel" }

// readRandom fills a mask key.
func readRandom(b []byte) (int, error) { return rand.Read(b) }

// dialWebSocket opens the tunnel entry and performs the upgrade handshake.
//
// A hand-written client instead of a dependency: the handshake is one GET with
// two extra headers, and gomobile builds are sensitive to module size.
func dialWebSocket(ctx context.Context, rawURL string, secret string) (*wsConn, error) {
	target, err := parseWSURL(rawURL)
	if err != nil {
		return nil, err
	}
	key := make([]byte, 16)
	if _, err := rand.Read(key); err != nil {
		return nil, err
	}

	headers := http.Header{}
	headers.Set("Upgrade", "websocket")
	headers.Set("Connection", "Upgrade")
	headers.Set("Sec-WebSocket-Key", base64.StdEncoding.EncodeToString(key))
	headers.Set("Sec-WebSocket-Version", "13")
	// The entry authenticates the handshake itself, before any frame is read:
	// sending the key in a hello message afterwards would only get us a closed
	// socket. Same bearer scheme as the rest of the API.
	if secret != "" {
		headers.Set("Authorization", "Bearer "+secret)
	}

	scheme := "https"
	if target.Scheme == "ws" {
		scheme = "http"
	}
	req := &http.Request{
		Method: http.MethodGet,
		URL: &url.URL{
			Scheme:   scheme,
			Host:     target.Host,
			Path:     target.Path,
			RawQuery: target.RawQuery,
		},
		Host:   target.Host,
		Header: headers,
	}

	var d net.Dialer
	client := &http.Client{Transport: &http.Transport{DialContext: d.DialContext}}
	resp, err := client.Do(req.WithContext(ctx))
	if err != nil {
		return nil, fmt.Errorf("dial %s: %w", rawURL, err)
	}
	if resp.StatusCode != http.StatusSwitchingProtocols {
		_ = resp.Body.Close()
		return nil, fmt.Errorf("隧道入口返回 %s（请检查服务器地址）", resp.Status)
	}
	// After a 101 the body is the upgraded connection, and writes go through the
	// same object. Asserting it is what proves that rather than assuming it.
	rw, ok := resp.Body.(io.ReadWriteCloser)
	if !ok {
		_ = resp.Body.Close()
		return nil, fmt.Errorf("隧道入口不支持双向连接")
	}
	return newWSConn(resp.Body, rw, resp.Body), nil
}

// parseWSURL validates and normalizes the tunnel address.
func parseWSURL(raw string) (*url.URL, error) {
	parsed, err := url.Parse(raw)
	if err != nil {
		return nil, fmt.Errorf("服务器地址无效: %w", err)
	}
	if parsed.Scheme != "ws" && parsed.Scheme != "wss" {
		return nil, fmt.Errorf("服务器地址必须以 ws:// 或 wss:// 开头")
	}
	if parsed.Host == "" {
		return nil, fmt.Errorf("服务器地址缺少主机名")
	}
	return parsed, nil
}
