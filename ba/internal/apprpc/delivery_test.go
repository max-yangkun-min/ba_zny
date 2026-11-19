package apprpc

import (
	"context"
	"encoding/json"
	"errors"
	"sync/atomic"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/redis/go-redis/v9"
)

func TestRegisteredCatalogAndIdempotentDeliveryRecoverAfterLostReply(t *testing.T) {
	gateway, caller, _ := setup(t)
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	tools := []*mcp.Tool{{Name: "publish", InputSchema: map[string]any{"type": "object"}, Annotations: &mcp.ToolAnnotations{IdempotentHint: true}}}
	var effects atomic.Int32
	firstCall := make(chan Message, 1)
	var original *Session
	original, _ = gateway.NewSession(func(handle string, message Message) error {
		if message.Method != "tools/call" {
			t.Error("registered discovery contacted provider")
		}
		effects.Add(1)
		original.Unregister(handle)
		firstCall <- message
		return errors.New("reply lost after commit")
	})
	defer original.Close()
	if err := original.Register(ctx, "first", "alice", "provider", capability, tools); err != nil {
		t.Fatal(err)
	}
	var catalog mcp.ListToolsResult
	if err := caller.Call(ctx, "alice", "provider", capability, "tools/list", nil, &catalog); err != nil || len(catalog.Tools) != 1 {
		t.Fatalf("catalog: %+v %v", catalog, err)
	}
	if err := caller.Call(ctx, "bob", "provider", capability, "tools/list", nil, &catalog); !errors.Is(err, ErrOffline) {
		t.Fatalf("cross-user catalog: %v", err)
	}
	if err := caller.Call(ctx, "alice", "provider", "wrong-capability", "tools/list", nil, &catalog); !errors.Is(err, ErrOffline) {
		t.Fatalf("foreign capability: %v", err)
	}
	params := map[string]any{"name": "publish", "sessionId": "session", "arguments": map[string]any{"requestId": "same-request", "content": "hello"}}
	done := make(chan error, 1)
	var result mcp.CallToolResult
	go func() { done <- caller.Call(ctx, "alice", "provider", capability, "tools/call", params, &result) }()
	var first Message
	select {
	case first = <-firstCall:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	// The catalog remains readable while the provider is disconnected.
	if err := caller.Call(ctx, "alice", "provider", capability, "tools/list", nil, &catalog); err != nil {
		t.Fatal(err)
	}
	var replayed atomic.Int32
	var replacement *Session
	replacement, _ = gateway.NewSession(func(handle string, message Message) error {
		if message.Method != "tools/call" || string(message.Params) != string(first.Params) {
			t.Errorf("replay changed invocation: %s", message.Params)
		}
		replayed.Add(1)
		// The application returns the persisted receipt for the same requestId.
		replacement.Receive(handle, Message{JSONRPC: "2.0", ID: message.ID, Result: json.RawMessage(`{"content":[{"type":"text","text":"same-receipt"}]}`)})
		return nil
	})
	defer replacement.Close()
	if err := replacement.Register(ctx, "second", "alice", "provider", capability, tools); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	if effects.Load() != 1 || replayed.Load() != 1 || len(result.Content) != 1 {
		t.Fatalf("effects=%d replays=%d result=%+v", effects.Load(), replayed.Load(), result)
	}
}

func TestApplicationDeliveryDoesNotRetryBusinessErrorsOrUnmarkedTools(t *testing.T) {
	for _, idempotent := range []bool{false, true} {
		t.Run(map[bool]string{false: "unmarked transport failure", true: "business error"}[idempotent], func(t *testing.T) {
			gateway, caller, _ := setup(t)
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			var calls atomic.Int32
			var session *Session
			session, _ = gateway.NewSession(func(handle string, message Message) error {
				calls.Add(1)
				if !idempotent {
					return errors.New("lost transport")
				}
				session.Receive(handle, Message{JSONRPC: "2.0", ID: message.ID, Error: &RPCError{-32000, "invalid message"}})
				return nil
			})
			defer session.Close()
			tools := []*mcp.Tool{{Name: "publish", InputSchema: map[string]any{"type": "object"}, Annotations: &mcp.ToolAnnotations{IdempotentHint: idempotent}}}
			if err := session.Register(ctx, "one", "alice", "provider", capability, tools); err != nil {
				t.Fatal(err)
			}
			var result any
			err := caller.Call(ctx, "alice", "provider", capability, "tools/call", map[string]any{"name": "publish"}, &result)
			if err == nil || ctx.Err() != nil || calls.Load() != 1 {
				t.Fatalf("err=%v ctx=%v calls=%d", err, ctx.Err(), calls.Load())
			}
		})
	}
}

func TestIdempotentDeliveryHonorsDeadlineWhileProviderIsOffline(t *testing.T) {
	gateway, caller, _ := setup(t)
	session, err := gateway.NewSession(func(string, Message) error { t.Error("offline invocation was dispatched"); return nil })
	if err != nil {
		t.Fatal(err)
	}
	defer session.Close()
	tools := []*mcp.Tool{{Name: "publish", InputSchema: map[string]any{"type": "object"}, Annotations: &mcp.ToolAnnotations{IdempotentHint: true}}}
	if err := session.Register(context.Background(), "one", "alice", "provider", capability, tools); err != nil {
		t.Fatal(err)
	}
	session.Unregister("one")
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	var result any
	err = caller.Call(ctx, "alice", "provider", capability, "tools/call", map[string]any{"name": "publish"}, &result)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("deadline lost: %v", err)
	}
}

func TestUnmarkedCallWaitsForAnUndeliveredRoute(t *testing.T) {
	for _, stale := range []bool{false, true} {
		t.Run(map[bool]string{false: "missing route", true: "no subscribers"}[stale], func(t *testing.T) {
			gateway, caller, _ := setup(t)
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			registry := key("alice", "provider", capability)
			if stale {
				if err := gateway.redis.Set(ctx, registry, "stale", 0).Err(); err != nil {
					t.Fatal(err)
				}
				if err := caller.callRoute(ctx, "stale", "tools/call", nil, nil); !errors.Is(err, errUndelivered) {
					t.Fatalf("zero subscribers: %v", err)
				}
			}
			var calls atomic.Int32
			var session *Session
			session, _ = gateway.NewSession(func(handle string, message Message) error {
				calls.Add(1)
				session.Receive(handle, Message{JSONRPC: "2.0", ID: message.ID, Result: json.RawMessage(`{"ok":true}`)})
				return nil
			})
			defer session.Close()
			disconnected, stop := context.WithTimeout(ctx, 100*time.Millisecond)
			defer stop()
			var output map[string]bool
			first := make(chan error, 1)
			go func() { first <- caller.Call(ctx, "alice", "provider", capability, "tools/call", nil, &output) }()
			select {
			case err := <-first:
				t.Fatalf("call returned before registration: %v", err)
			case <-disconnected.Done():
			}
			if err := gateway.redis.Del(ctx, registry).Err(); err != nil {
				t.Fatal(err)
			}
			if err := session.Register(ctx, "fresh", "alice", "provider", capability, nil); err != nil {
				t.Fatal(err)
			}
			if err := <-first; err != nil || !output["ok"] || calls.Load() != 1 {
				t.Fatalf("call: %v, output: %v, count: %d", err, output, calls.Load())
			}
		})
	}
}

type lostPublishReply struct {
	attempts atomic.Int32
}

func (hook *lostPublishReply) DialHook(next redis.DialHook) redis.DialHook { return next }
func (hook *lostPublishReply) ProcessPipelineHook(next redis.ProcessPipelineHook) redis.ProcessPipelineHook {
	return next
}
func (hook *lostPublishReply) ProcessHook(next redis.ProcessHook) redis.ProcessHook {
	return func(ctx context.Context, command redis.Cmder) error {
		err := next(ctx, command)
		if command.Name() == "publish" {
			hook.attempts.Add(1)
			if err == nil {
				return errors.New("publish acknowledgement lost")
			}
		}
		return err
	}
}

func TestUnmarkedCallDoesNotRetryWhenPublishReplyIsLost(t *testing.T) {
	gateway, caller, _ := setup(t)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	hook := &lostPublishReply{}
	caller.redis.AddHook(hook)
	handled := make(chan struct{}, 1)
	provider, err := gateway.NewSession(func(string, Message) error { handled <- struct{}{}; return nil })
	if err != nil {
		t.Fatal(err)
	}
	defer provider.Close()
	if err := provider.Register(ctx, "handle", "alice", "provider", capability, nil); err != nil {
		t.Fatal(err)
	}
	if err := caller.Call(ctx, "alice", "provider", capability, "tools/call", nil, nil); !errors.Is(err, ErrOffline) || hook.attempts.Load() != 1 {
		t.Fatalf("result: %v, publish attempts: %d", err, hook.attempts.Load())
	}
	select {
	case <-handled:
	case <-ctx.Done():
		t.Fatal("publish did not reach the provider")
	}
}
