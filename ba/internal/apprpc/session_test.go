package apprpc

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"testing"
	"time"
)

func TestSharedSessionRoutesSameProviderByUserAndRejectsForeignResults(t *testing.T) {
	gateway, caller, _ := setup(t)
	type outgoing struct {
		handle  string
		message Message
	}
	sent := make(chan outgoing, 8)
	session, err := gateway.NewSession(func(handle string, message Message) error { sent <- outgoing{handle, message}; return nil })
	if err != nil {
		t.Fatal(err)
	}
	defer session.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	for _, user := range []string{"alice", "bob"} {
		if err := session.Register(ctx, user, user, "provider", capability, nil); err != nil {
			t.Fatal(err)
		}
	}
	if connections, sources := gateway.ConnectionStats(); connections != 1 || sources != 2 {
		t.Fatalf("connections=%d sources=%d", connections, sources)
	}
	if session.Register(ctx, "duplicate", "alice", "provider", capability, nil) == nil {
		t.Fatal("duplicate source accepted")
	}
	done := make(chan error, 1)
	go func() {
		var result any
		done <- caller.Call(ctx, "alice", "provider", capability, "tools/list", nil, &result)
	}()
	var request outgoing
	select {
	case request = <-sent:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	if request.handle != "alice" {
		t.Fatalf("request routed to %q", request.handle)
	}
	response := Message{JSONRPC: "2.0", ID: request.message.ID, Result: json.RawMessage(`{"tools":[]}`)}
	session.Receive("bob", response)
	session.peer.mu.Lock()
	pending := session.peer.pending[request.message.ID]
	if len(pending) != 0 {
		t.Error("foreign source supplied a result")
	}
	session.peer.mu.Unlock()
	session.Receive("alice", response)
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	session.Unregister("alice")
	if _, sources := gateway.ConnectionStats(); sources != 1 {
		t.Fatal("unregister affected another user")
	}
}

func TestSharedSessionWriteFailureAndSourceCancellation(t *testing.T) {
	for _, cancelSource := range []bool{false, true} {
		t.Run(map[bool]string{false: "transport failure", true: "source cancellation"}[cancelSource], func(t *testing.T) {
			gateway, caller, _ := setup(t)
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			entered, release := make(chan struct{}), make(chan struct{})
			releaseWrite := sync.OnceFunc(func() { close(release) })
			var session *Session
			var err error
			session, err = gateway.NewSession(func(handle string, message Message) error {
				if handle == "alice" {
					close(entered)
					<-release
					return errors.New("write failed")
				}
				session.Receive(handle, Message{JSONRPC: "2.0", ID: message.ID, Result: json.RawMessage(`{"tools":[]}`)})
				return nil
			})
			if err != nil {
				t.Fatal(err)
			}
			defer session.Close()
			defer releaseWrite()
			for _, user := range []string{"alice", "bob"} {
				if err := session.Register(ctx, user, user, "provider", capability, nil); err != nil {
					t.Fatal(err)
				}
			}
			done := make(chan error, 1)
			go func() {
				var result any
				done <- caller.Call(ctx, "alice", "provider", capability, "tools/list", nil, &result)
			}()
			select {
			case <-entered:
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			}
			if cancelSource {
				session.Unregister("alice")
			}
			releaseWrite()
			select {
			case err := <-done:
				if err == nil {
					t.Fatal("failed write succeeded")
				}
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			}
			if cancelSource {
				select {
				case <-session.Done():
					t.Fatal("one source ended the shared session")
				default:
				}
				var result any
				if err := caller.Call(ctx, "bob", "provider", capability, "tools/list", nil, &result); err != nil {
					t.Fatal(err)
				}
			} else {
				select {
				case <-session.Done():
				case <-ctx.Done():
					t.Fatal("write failure did not end routing")
				}
				session.Close()
				if connections, providers := gateway.ConnectionStats(); connections != 0 || providers != 0 {
					t.Fatal("failed session retained registrations")
				}
			}
		})
	}
}
