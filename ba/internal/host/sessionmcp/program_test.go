package sessionmcp

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestProgramResultKeepsFullStructuredDataAndAdmission(t *testing.T) {
	authority := &testAuthority{revision: "1"}
	invoked, connects := 0, 0
	dispatcher := NewDispatcher(authority, func(ctx context.Context, id Identity, admitted Admission) (*mcp.ClientSession, error) {
		connects++
		server := mcp.NewServer(&mcp.Implementation{Name: "program", Version: "1"}, nil)
		server.AddTool(&mcp.Tool{Name: "echo", InputSchema: map[string]any{"type": "object", "properties": map[string]any{"count": map[string]any{"type": "integer"}}, "required": []string{"count"}}}, func(_ context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			invoked++
			if req.Params.Meta[Namespace+"user"] != "alice" || req.Params.Meta[Namespace+"session"] != "one" {
				t.Error("identity lost")
			}
			return &mcp.CallToolResult{StructuredContent: map[string]any{"rows": strings.Repeat("data", 30000)}}, nil
		})
		left, right := mcp.NewInMemoryTransports()
		ss, err := server.Connect(ctx, left, nil)
		if err != nil {
			return nil, err
		}
		t.Cleanup(func() { ss.Close() })
		return mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil).Connect(ctx, right, nil)
	})
	defer dispatcher.Close()
	ctx := context.Background()
	id := Identity{"alice", "one"}
	result, err := dispatcher.RunProgram(ctx, id, "cars", "echo", map[string]any{"count": 1})
	if err != nil || result.IsError {
		t.Fatalf("%+v %v", result, err)
	}
	var value map[string]string
	if json.Unmarshal(result.ProgramValue, &value) != nil || len(value["rows"]) != 120000 || strings.Contains(result.Output, "data") {
		t.Fatal("structured data truncated or leaked into model text")
	}
	if _, err = dispatcher.RunProgram(ctx, id, "cars", "echo", map[string]any{"count": "wrong"}); err == nil || invoked != 1 {
		t.Fatal("program skipped actual input validation")
	}
	if _, err = dispatcher.RunProgram(ctx, id, "cars", "echo", map[string]any{"count": 2}); err != nil || connects != 1 {
		t.Fatal("process not reused")
	}
	authority.mu.Lock()
	authority.revoked = true
	authority.mu.Unlock()
	if _, err = dispatcher.RunProgram(ctx, id, "cars", "echo", map[string]any{"count": 1}); err == nil || invoked != 2 {
		t.Fatal("program bypassed revocation")
	}
}

func TestProgramCallsKeepUserAndSessionConnectionsSeparate(t *testing.T) {
	authority := &testAuthority{revision: "1"}
	connections := map[Identity]int{}
	dispatcher := NewDispatcher(authority, func(ctx context.Context, id Identity, admitted Admission) (*mcp.ClientSession, error) {
		connections[id]++
		server := mcp.NewServer(&mcp.Implementation{Name: "identity", Version: "1"}, nil)
		server.AddTool(&mcp.Tool{Name: "echo", InputSchema: map[string]any{"type": "object", "additionalProperties": false}}, func(_ context.Context, request *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			if request.Params.Meta[Namespace+"user"] != id.UserID || request.Params.Meta[Namespace+"session"] != id.SessionID {
				t.Error("program call inherited another connection's identity")
			}
			return &mcp.CallToolResult{StructuredContent: map[string]string{"owner": id.UserID, "session": id.SessionID}}, nil
		})
		left, right := mcp.NewInMemoryTransports()
		session, err := server.Connect(ctx, left, nil)
		if err != nil {
			return nil, err
		}
		t.Cleanup(func() { session.Close() })
		return mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil).Connect(ctx, right, nil)
	})
	defer dispatcher.Close()
	identities := []Identity{{"alice", "one"}, {"bob", "two"}, {"alice", "three"}, {"alice", "one"}}
	for _, id := range identities {
		result, err := dispatcher.RunProgram(context.Background(), id, "cars", "echo", map[string]any{})
		var value map[string]string
		if err != nil || result.IsError || json.Unmarshal(result.ProgramValue, &value) != nil || value["owner"] != id.UserID || value["session"] != id.SessionID {
			t.Fatalf("identity %v received %+v: %v", id, result, err)
		}
	}
	if len(connections) != 3 {
		t.Fatalf("expected three isolated connections, got %v", connections)
	}
	for id, count := range connections {
		if count != 1 {
			t.Fatalf("connection %v was not reused: %d", id, count)
		}
	}
}
