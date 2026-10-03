// Package execution speaks the sandbox daemon's authenticated TCP protocol.
package execution

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"sync"
	"time"
)

const maxFrame = 8 << 20

type Frame struct {
	ID     string          `json:"id"`
	Type   string          `json:"type"`
	OK     *bool           `json:"ok"`
	Result json.RawMessage `json:"result"`
	Error  string          `json:"error"`
	Code   string          `json:"code"`
	Data   string          `json:"data_base64"`
}

type Client struct {
	conn    net.Conn
	token   string
	writeMu sync.Mutex
	mu      sync.Mutex
	pending map[string]chan Frame
	closed  bool
}

func Dial(ctx context.Context, address, token string) (*Client, error) {
	if address == "" || token == "" {
		return nil, errors.New("sandbox address and token are required")
	}
	conn, err := (&net.Dialer{Timeout: 5 * time.Second}).DialContext(ctx, "tcp", address)
	if err != nil {
		return nil, err
	}
	client := &Client{conn: conn, token: token, pending: make(map[string]chan Frame)}
	go client.read()
	return client, nil
}

func (c *Client) Close() error {
	c.failPending()
	return c.conn.Close()
}

func (c *Client) failPending() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return
	}
	c.closed = true
	for _, channel := range c.pending {
		close(channel)
	}
	clear(c.pending)
}

func (c *Client) read() {
	reader := bufio.NewReader(c.conn)
	for {
		var header [4]byte
		if _, err := io.ReadFull(reader, header[:]); err != nil {
			c.failPending()
			return
		}
		size := binary.BigEndian.Uint32(header[:])
		if size == 0 || size > maxFrame {
			c.failPending()
			_ = c.conn.Close()
			return
		}
		data := make([]byte, size)
		if _, err := io.ReadFull(reader, data); err != nil {
			c.failPending()
			return
		}
		var frame Frame
		if err := json.Unmarshal(data, &frame); err != nil {
			c.failPending()
			_ = c.conn.Close()
			return
		}
		c.mu.Lock()
		channel := c.pending[frame.ID]
		if channel != nil {
			select {
			case channel <- frame:
			default:
				// A stalled consumer must not block cancellation responses.
				c.mu.Unlock()
				c.failPending()
				_ = c.conn.Close()
				return
			}
		}
		c.mu.Unlock()
	}
}

func (c *Client) start(id, method string, params any) (<-chan Frame, error) {
	if id == "" || method == "" {
		return nil, errors.New("call ID and method are required")
	}
	channel := make(chan Frame, 256)
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return nil, ErrDisconnected
	}
	if _, exists := c.pending[id]; exists {
		c.mu.Unlock()
		return nil, fmt.Errorf("duplicate call ID %q", id)
	}
	c.pending[id] = channel
	c.mu.Unlock()
	payload, err := json.Marshal(map[string]any{"id": id, "token": c.token, "method": method, "params": params})
	if err != nil {
		c.remove(id)
		return nil, err
	}
	c.writeMu.Lock()
	_ = c.conn.SetWriteDeadline(time.Now().Add(30 * time.Second))
	_, err = c.conn.Write(append(payload, '\n'))
	c.writeMu.Unlock()
	if err != nil {
		c.remove(id)
		c.failPending()
		return nil, ErrDisconnected
	}
	return channel, nil
}

func (c *Client) remove(id string) {
	c.mu.Lock()
	delete(c.pending, id)
	c.mu.Unlock()
}

// Call returns the raw daemon result and any streamed output. A context
// deadline leaves the request in flight so the caller can send cancel_execution.
func (c *Client) Call(ctx context.Context, id, method string, params any, onOutput func(string)) (json.RawMessage, error) {
	channel, err := c.start(id, method, params)
	if err != nil {
		return nil, err
	}
	defer c.remove(id)
	for {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case frame, ok := <-channel:
			if !ok {
				return nil, ErrDisconnected
			}
			if frame.Type == "output" {
				if onOutput != nil {
					onOutput(frame.Data)
				}
				continue
			}
			if frame.Type != "result" || frame.OK == nil {
				return nil, resultUnknown{errors.New("invalid daemon frame")}
			}
			if !*frame.OK {
				return nil, fmt.Errorf("daemon %s: %s", frame.Code, frame.Error)
			}
			return frame.Result, nil
		}
	}
}

// Cancel requires an explicit stopped=true acknowledgement. Anything else
// leaves side effects uncertain, so the run must end as interrupted.
func (c *Client) Cancel(ctx context.Context, id, executionID string) error {
	result, err := c.Call(ctx, id, "cancel_execution", map[string]string{"execution_id": executionID}, nil)
	if err != nil {
		return errors.Join(ErrStopUnconfirmed, err)
	}
	var value struct {
		Stopped bool `json:"stopped"`
	}
	if json.Unmarshal(result, &value) != nil || !value.Stopped {
		return ErrStopUnconfirmed
	}
	return nil
}
