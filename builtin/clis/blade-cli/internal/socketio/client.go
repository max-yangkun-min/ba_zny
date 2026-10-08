// Package socketio implements the small Engine.IO v4 / Socket.IO subset used by
// Blade chat control. It reads chat controls from durable log envelopes and ignores token payloads.
package socketio

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/gorilla/websocket"
)

type Client struct {
	baseURL string
	token   string
	version string

	conn      *websocket.Conn
	writeMu   sync.Mutex
	ackMu     sync.Mutex
	acks      map[uint64]chan ackResult
	nextAckID atomic.Uint64
	events    chan Event
	errors    chan error
	done      chan struct{}
	closeOnce sync.Once
}

type ackResult struct {
	value map[string]any
	err   error
}

var ErrAuthentication = errors.New("Socket.IO authentication rejected")

func New(baseURL, token, version string) *Client {
	return &Client{
		baseURL: strings.TrimRight(baseURL, "/"),
		token:   token,
		version: version,
		acks:    make(map[uint64]chan ackResult),
		events:  make(chan Event, 32),
		errors:  make(chan error, 1),
		done:    make(chan struct{}),
	}
}

func (c *Client) Connect(ctx context.Context) error {
	socketURL, err := websocketURL(c.baseURL)
	if err != nil {
		return err
	}
	conn, resp, err := websocket.DefaultDialer.DialContext(ctx, socketURL, http.Header{})
	if err != nil {
		if resp != nil {
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
				return fmt.Errorf("%w (status %d)", ErrAuthentication, resp.StatusCode)
			}
			return fmt.Errorf("Socket.IO handshake failed (status %d): %w", resp.StatusCode, err)
		}
		return fmt.Errorf("Socket.IO connection failed: %w", err)
	}
	c.conn = conn

	if err := c.readEngineOpen(ctx); err != nil {
		_ = conn.Close()
		return err
	}
	auth, err := json.Marshal(map[string]string{
		"token":       c.token,
		"sdk":         "blade-cli",
		"sdk_version": c.version,
	})
	if err != nil {
		_ = conn.Close()
		return err
	}
	if err := c.writeText("40" + string(auth)); err != nil {
		_ = conn.Close()
		return err
	}
	if err := c.readSocketConnect(ctx); err != nil {
		_ = conn.Close()
		return err
	}
	go c.readLoop()
	return nil
}

func websocketURL(base string) (string, error) {
	parsed, err := url.Parse(base)
	if err != nil {
		return "", fmt.Errorf("invalid BLADE_API_URL: %w", err)
	}
	switch parsed.Scheme {
	case "http":
		parsed.Scheme = "ws"
	case "https":
		parsed.Scheme = "wss"
	default:
		return "", fmt.Errorf("BLADE_API_URL must use http or https")
	}
	parsed.Path = strings.TrimRight(parsed.Path, "/") + "/socket.io/"
	query := parsed.Query()
	query.Set("EIO", "4")
	query.Set("transport", "websocket")
	parsed.RawQuery = query.Encode()
	return parsed.String(), nil
}

func (c *Client) readEngineOpen(ctx context.Context) error {
	for {
		message, err := c.readText(ctx)
		if err != nil {
			return fmt.Errorf("read Engine.IO handshake: %w", err)
		}
		if strings.HasPrefix(message, "0") {
			var open struct {
				SID string `json:"sid"`
			}
			if err := json.Unmarshal([]byte(strings.TrimPrefix(message, "0")), &open); err != nil {
				return fmt.Errorf("decode Engine.IO handshake: %w", err)
			}
			if open.SID == "" {
				return fmt.Errorf("Engine.IO handshake did not include sid")
			}
			return nil
		}
		if strings.HasPrefix(message, "2") {
			if err := c.writeText("3" + strings.TrimPrefix(message, "2")); err != nil {
				return err
			}
		}
	}
}

func (c *Client) readSocketConnect(ctx context.Context) error {
	for {
		message, err := c.readText(ctx)
		if err != nil {
			return fmt.Errorf("read Socket.IO handshake: %w", err)
		}
		switch {
		case strings.HasPrefix(message, "40"):
			return nil
		case strings.HasPrefix(message, "44"):
			return fmt.Errorf("%w: %s", ErrAuthentication, strings.TrimPrefix(message, "44"))
		case strings.HasPrefix(message, "2"):
			if err := c.writeText("3" + strings.TrimPrefix(message, "2")); err != nil {
				return err
			}
		}
	}
}

func (c *Client) readText(ctx context.Context) (string, error) {
	type result struct {
		message string
		err     error
	}
	resultCh := make(chan result, 1)
	go func() {
		for {
			messageType, data, err := c.conn.ReadMessage()
			if err != nil {
				resultCh <- result{err: err}
				return
			}
			if messageType == websocket.TextMessage {
				resultCh <- result{message: string(data)}
				return
			}
		}
	}()
	select {
	case <-ctx.Done():
		_ = c.conn.Close()
		return "", ctx.Err()
	case result := <-resultCh:
		return result.message, result.err
	}
}

func (c *Client) readLoop() {
	for {
		messageType, data, err := c.conn.ReadMessage()
		if err != nil {
			c.finish(err)
			return
		}
		if messageType != websocket.TextMessage {
			continue
		}
		message := string(data)
		switch {
		case strings.HasPrefix(message, "2"):
			if err := c.writeText("3" + strings.TrimPrefix(message, "2")); err != nil {
				c.finish(err)
				return
			}
		case strings.HasPrefix(message, "42"):
			event, err := decodeEvent(strings.TrimPrefix(message, "42"))
			if err != nil {
				c.reportError(err)
				continue
			}
			for _, control := range controlEvents(event) {
				select {
				case c.events <- control:
				default:
					// A long history must not prevent reading the send receipt.
					// The existing REST fallback reconciles an overflow.
					c.reportError(errors.New("chat control backlog; query session history"))
				case <-c.done:
					return
				}
			}
		case strings.HasPrefix(message, "43"):
			c.handleAck(strings.TrimPrefix(message, "43"))
		case strings.HasPrefix(message, "44"):
			c.reportError(fmt.Errorf("Socket.IO error: %s", strings.TrimPrefix(message, "44")))
		case message == "41":
			c.finish(errors.New("Socket.IO server disconnected"))
			return
		}
	}
}

func isControlEvent(name string) bool {
	switch name {
	case "chat:start", "chat:end", "chat:error", "system:error":
		return true
	default:
		return false
	}
}

func (c *Client) handleAck(payload string) {
	index := 0
	for index < len(payload) && payload[index] >= '0' && payload[index] <= '9' {
		index++
	}
	if index == 0 {
		c.reportError(fmt.Errorf("Socket.IO ack is missing id"))
		return
	}
	id, err := strconv.ParseUint(payload[:index], 10, 64)
	if err != nil {
		c.reportError(fmt.Errorf("decode Socket.IO ack id: %w", err))
		return
	}
	value, err := decodeAck(payload[index:])
	c.ackMu.Lock()
	waiter := c.acks[id]
	delete(c.acks, id)
	c.ackMu.Unlock()
	if waiter != nil {
		waiter <- ackResult{value: value, err: err}
	}
}

func (c *Client) Emit(event string, payload any) error {
	packet, err := encodeEventPacket("", event, payload)
	if err != nil {
		return err
	}
	return c.writeText(packet)
}

func (c *Client) Call(ctx context.Context, event string, payload any) (map[string]any, error) {
	id := c.nextAckID.Add(1)
	waiter := make(chan ackResult, 1)
	c.ackMu.Lock()
	c.acks[id] = waiter
	c.ackMu.Unlock()

	packet, err := encodeEventPacket(strconv.FormatUint(id, 10), event, payload)
	if err != nil {
		c.removeAck(id)
		return nil, err
	}
	if err := c.writeText(packet); err != nil {
		c.removeAck(id)
		return nil, err
	}
	select {
	case <-ctx.Done():
		c.removeAck(id)
		return nil, ctx.Err()
	case result := <-waiter:
		return result.value, result.err
	case <-c.done:
		c.removeAck(id)
		return nil, errors.New("Socket.IO connection closed before ack")
	}
}

func encodeEventPacket(ackID, event string, payload any) (string, error) {
	raw, err := json.Marshal([]any{event, payload})
	if err != nil {
		return "", fmt.Errorf("encode Socket.IO event %q: %w", event, err)
	}
	return "42" + ackID + string(raw), nil
}

func (c *Client) writeText(message string) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	if c.conn == nil {
		return errors.New("Socket.IO client is not connected")
	}
	return c.conn.WriteMessage(websocket.TextMessage, []byte(message))
}

func (c *Client) removeAck(id uint64) {
	c.ackMu.Lock()
	delete(c.acks, id)
	c.ackMu.Unlock()
}

func (c *Client) Events() <-chan Event { return c.events }
func (c *Client) Errors() <-chan error { return c.errors }

func (c *Client) Close() error {
	var closeErr error
	c.closeOnce.Do(func() {
		close(c.done)
		if c.conn != nil {
			c.writeMu.Lock()
			_ = c.conn.WriteMessage(websocket.TextMessage, []byte("41"))
			closeErr = c.conn.Close()
			c.writeMu.Unlock()
		}
		c.failAcks(errors.New("Socket.IO client closed"))
	})
	return closeErr
}

func (c *Client) finish(err error) {
	c.closeOnce.Do(func() {
		close(c.done)
		c.failAcks(err)
		if c.conn != nil {
			_ = c.conn.Close()
		}
	})
	c.reportError(err)
}

func (c *Client) failAcks(err error) {
	c.ackMu.Lock()
	defer c.ackMu.Unlock()
	for id, waiter := range c.acks {
		waiter <- ackResult{err: err}
		delete(c.acks, id)
	}
}

func (c *Client) reportError(err error) {
	if err == nil {
		return
	}
	select {
	case c.errors <- err:
	default:
	}
}
