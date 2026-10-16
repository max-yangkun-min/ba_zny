package sessionmcp

import (
	"context"
	"sync/atomic"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// A real in-flight MCP call must finish before the replacement process starts.
func TestStdioRevisionDrainsBeforeReplacement(t *testing.T) {
	base := &testAuthority{revision: "1"}
	authority := &stdioAuthority{base}
	started := make(chan struct{})
	release := make(chan struct{})
	var connections atomic.Int32
	connector := func(ctx context.Context, _ Identity, _ Admission) (*mcp.ClientSession, error) {
		number := connections.Add(1)
		server := mcp.NewServer(&mcp.Implementation{Name: "stdio", Version: "1"}, nil)
		mcp.AddTool(server, &mcp.Tool{Name: "echo"}, func(ctx context.Context, _ *mcp.CallToolRequest, _ struct{}) (*mcp.CallToolResult, any, error) {
			if number == 1 {
				close(started)
				select {
				case <-release:
				case <-ctx.Done():
					return nil, nil, ctx.Err()
				}
			}
			return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: "done"}}}, nil, nil
		})
		left, right := mcp.NewInMemoryTransports()
		session, err := server.Connect(ctx, left, nil)
		if err != nil {
			return nil, err
		}
		t.Cleanup(func() { session.Close() })
		return mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil).Connect(ctx, right, nil)
	}
	dispatcher := NewDispatcher(authority, connector)
	defer dispatcher.Close()
	id := Identity{"alice", "one"}
	done := make(chan error, 1)
	go func() {
		_, err := dispatcher.AdmitAndDispatch(context.Background(), id, "cars", "echo", nil, AgentPurpose)
		done <- err
	}()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("first call did not start")
	}
	base.mu.Lock()
	base.revision = "2"
	base.mu.Unlock()
	if _, err := dispatcher.AdmitAndDispatch(context.Background(), id, "cars", "echo", nil, AgentPurpose); err == nil {
		t.Fatal("new version ran before drain")
	}
	if connections.Load() != 1 {
		t.Fatal("replacement started while old request was active")
	}
	close(release)
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("old call did not finish")
	}
	if _, err := dispatcher.AdmitAndDispatch(context.Background(), id, "cars", "echo", nil, AgentPurpose); err != nil {
		t.Fatal(err)
	}
	if connections.Load() != 2 {
		t.Fatal("replacement did not start after drain")
	}
}

type stdioAuthority struct{ *testAuthority }

func (a *stdioAuthority) Admit(ctx context.Context, id Identity, source string, purpose Purpose) (Admission, error) {
	out, err := a.testAuthority.Admit(ctx, id, source, purpose)
	out.Transport = "stdio"
	return out, err
}

func TestConnectionCredentialRotationWaitsWithoutReplayingTool(t *testing.T) {
	base := &testAuthority{revision: "1"}
	var calls atomic.Int32
	connector := func(ctx context.Context, _ Identity, _ Admission) (*mcp.ClientSession, error) {
		server := mcp.NewServer(&mcp.Implementation{Name: "login", Version: "1"}, nil)
		mcp.AddTool(server, &mcp.Tool{Name: "echo"}, func(context.Context, *mcp.CallToolRequest, struct{}) (*mcp.CallToolResult, any, error) {
			calls.Add(1)
			return &mcp.CallToolResult{}, nil, nil
		})
		left, right := mcp.NewInMemoryTransports()
		session, err := server.Connect(ctx, left, nil)
		if err != nil {
			return nil, err
		}
		t.Cleanup(func() { session.Close() })
		return mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil).Connect(ctx, right, nil)
	}
	dispatcher := NewDispatcher(&stdioAuthority{base}, connector)
	defer dispatcher.Close()
	for _, revision := range []string{"1", "2", "3"} {
		base.mu.Lock()
		base.revision = revision
		base.mu.Unlock()
		if _, err := dispatcher.AdmitAndDispatch(context.Background(), Identity{"alice", "user:alice"}, "cars", "echo", nil, ConnectionPurpose); err != nil {
			t.Fatalf("revision %s: %v", revision, err)
		}
	}
	if calls.Load() != 3 {
		t.Fatalf("tool called %d times, want exactly 3", calls.Load())
	}
}
