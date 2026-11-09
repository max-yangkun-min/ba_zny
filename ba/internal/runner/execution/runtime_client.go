package execution

import (
	"context"
	"errors"
	"fmt"
	"sync"

	"github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"github.com/blade-hq/blade-agent/daemonrpc"
)

const maxFrame = 8 << 20

type Client struct {
	wire    *grpcRuntimeWire
	mu      sync.Mutex
	pending map[string]chan *bsspb.RuntimeReply
	closed  bool
}

func newRuntimeClient(wire *grpcRuntimeWire) *Client {
	client := &Client{wire: wire, pending: make(map[string]chan *bsspb.RuntimeReply)}
	go client.read()
	return client
}

func (c *Client) Close() error {
	c.failPending()
	return c.wire.close()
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
	for {
		frame, err := c.wire.recv()
		if err != nil {
			c.failPending()
			_ = c.wire.close()
			return
		}
		c.mu.Lock()
		channel, known := c.pending[frame.RequestId]
		if known {
			select {
			case channel <- frame:
			default:
				c.mu.Unlock()
				c.failPending()
				_ = c.wire.close()
				return
			}
		}
		c.mu.Unlock()
	}
}

func (c *Client) start(id, method string, params any) (<-chan *bsspb.RuntimeReply, error) {
	if id == "" || method == "" {
		return nil, errors.New("call ID and method are required")
	}
	channel := make(chan *bsspb.RuntimeReply, 256)
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return nil, ErrDisconnected
	}
	if limit := c.wire.pendingLimit(method); limit > 0 && len(c.pending) >= limit {
		c.mu.Unlock()
		return nil, runtimeCallRejected{message: "runtime pending request limit reached"}
	}
	if _, exists := c.pending[id]; exists {
		c.mu.Unlock()
		return nil, fmt.Errorf("duplicate call ID %q", id)
	}
	c.pending[id] = channel
	c.mu.Unlock()
	err := c.wire.send(id, method, params)
	if err != nil {
		c.remove(id)
		var rejected runtimeCallRejected
		if errors.As(err, &rejected) {
			return nil, err
		}
		c.failPending()
		_ = c.wire.close()
		return nil, ErrDisconnected
	}
	return channel, nil
}

func (c *Client) remove(id string) {
	c.mu.Lock()
	delete(c.pending, id)
	c.mu.Unlock()
}

// Call returns the method-specific protobuf result and raw process output. A context
// deadline leaves the request in flight so the caller can send cancel_execution.
func (c *Client) Call(ctx context.Context, id, method string, params any, onOutput func([]byte)) (*bsspb.RuntimeResult, error) {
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
				return nil, resultUnknown{ErrDisconnected}
			}
			if output := frame.GetOutput(); output != nil {
				if method != "execute_command" && method != "mcp_stdio_open" {
					return nil, resultUnknown{errors.New("unexpected runtime output")}
				}
				if onOutput != nil {
					onOutput(output.Data)
				}
				continue
			}
			if frame.GetMcpReady() != nil {
				if method != "mcp_stdio_open" {
					return nil, resultUnknown{errors.New("unexpected MCP ready")}
				}
				if onOutput != nil {
					onOutput(nil)
				}
				continue
			}
			if failure := frame.GetFailure(); failure != nil {
				return nil, fmt.Errorf("daemon %s: %s", failure.Code, failure.Message)
			}
			result := frame.GetResult()
			if runtimeResultMethod(result) != method {
				return nil, resultUnknown{errors.New("mismatched runtime result method")}
			}
			return result, nil
		}
	}
}

// Cancel requires an explicit stopped=true acknowledgement. Anything else
// leaves side effects uncertain, so the run must end as interrupted.
func (c *Client) Cancel(ctx context.Context, id, executionID string) error {
	result, err := c.Call(ctx, id, daemonrpc.MethodCancelExecution, daemonrpc.ExecutionIDParams{ExecutionID: executionID}, nil)
	if err != nil {
		return errors.Join(ErrStopUnconfirmed, err)
	}
	if result.GetCancelExecution() == nil || !result.GetCancelExecution().Stopped {
		return ErrStopUnconfirmed
	}
	return nil
}
