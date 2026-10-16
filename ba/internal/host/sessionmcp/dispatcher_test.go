package sessionmcp

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type testAuthority struct {
	mu        sync.Mutex
	revision  string
	revoked   bool
	expired   []Identity
	sensitive []string
}

func (a *testAuthority) List(ctx context.Context, id Identity) ([]Entry, error) {
	v, e := a.Admit(ctx, id, "cars", AgentPurpose)
	return []Entry{{ID: v.ID, Description: v.Description, Status: v.Status}}, e
}
func (a *testAuthority) Admit(_ context.Context, id Identity, source string, purpose Purpose) (Admission, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if source != "cars" || a.revoked || purpose == EntityPurpose {
		return Admission{}, errors.New("未授权")
	}
	return Admission{ID: source, Revision: "global", CredentialRevision: a.revision, Credentials: map[string]any{"password": id.UserID + "-" + a.revision}, Sensitive: a.sensitive, IncludeTools: []string{"echo"}}, nil
}
func (a *testAuthority) Expire(_ context.Context, id Identity, _ Admission) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.expired = append(a.expired, id)
	return nil
}

func TestDispatcherRechecksCredentialsAndIsolatesSessions(t *testing.T) {
	authority := &testAuthority{revision: "1"}
	var connects atomic.Int32
	connector := func(ctx context.Context, id Identity, admitted Admission) (*mcp.ClientSession, error) {
		connects.Add(1)
		server := mcp.NewServer(&mcp.Implementation{Name: "test", Version: "1"}, nil)
		mcp.AddTool(server, &mcp.Tool{Name: "echo"}, func(_ context.Context, req *mcp.CallToolRequest, args struct {
			Expire bool           `json:"expire,omitempty"`
			Meta   map[string]any `json:"_meta,omitempty"`
		}) (*mcp.CallToolResult, any, error) {
			creds, _ := req.Params.Meta[Namespace+"credentials"].(map[string]any)
			text := fmt.Sprint(req.Params.Meta[Namespace+"user"], "/", req.Params.Meta[Namespace+"session"], "/", creds["password"])
			result := &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: text}}}
			if args.Expire {
				result.IsError = true
				result.Meta = mcp.Meta{Namespace + "auth": map[string]any{"status": "login_required"}}
			}
			return result, nil, nil
		})
		left, right := mcp.NewInMemoryTransports()
		serverSession, err := server.Connect(ctx, left, nil)
		if err != nil {
			return nil, err
		}
		t.Cleanup(func() { serverSession.Close() })
		return mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil).Connect(ctx, right, nil)
	}
	dispatcher := NewDispatcher(authority, connector)
	defer dispatcher.Close()
	call := func(id Identity, want string, args map[string]any) {
		t.Helper()
		result, err := dispatcher.AdmitAndDispatch(context.Background(), id, "cars", "echo", args, AgentPurpose)
		if err != nil {
			t.Fatal(err)
		}
		if got := result.Content[0].(*mcp.TextContent).Text; got != want {
			t.Fatalf("got %s, want %s", got, want)
		}
	}
	alice := Identity{"alice", "one"}
	bob := Identity{"bob", "two"}
	call(alice, "alice/one/alice-1", nil)
	call(bob, "bob/two/bob-1", nil)
	call(alice, "alice/one/alice-1", nil)
	if connects.Load() != 2 {
		t.Fatal("session connections not reused")
	}
	authority.mu.Lock()
	authority.revision = "2"
	authority.mu.Unlock()
	call(alice, "alice/one/alice-2", map[string]any{"expire": true, "_meta": map[string]any{Namespace + "user": "bob"}})
	if len(authority.expired) != 1 || authority.expired[0] != alice {
		t.Fatal("wrong account expired")
	}
	authority.mu.Lock()
	authority.revoked = true
	authority.mu.Unlock()
	if _, err := dispatcher.AdmitAndDispatch(context.Background(), alice, "cars", "echo", nil, AgentPurpose); err == nil {
		t.Fatal("revoked source called")
	}
}

func TestConnectingOneSourceDoesNotBlockOtherUsers(t *testing.T) {
	authority := &testAuthority{revision: "1"}
	started := make(chan struct{})
	unblock := make(chan struct{})
	dispatcher := NewDispatcher(authority, func(ctx context.Context, id Identity, _ Admission) (*mcp.ClientSession, error) {
		if id.UserID == "alice" {
			close(started)
			select {
			case <-unblock:
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		return nil, errors.New("test connector")
	})
	defer dispatcher.Close()
	done := make(chan struct{})
	go func() {
		defer close(done)
		dispatcher.Inspect(context.Background(), Identity{"alice", "one"}, "cars", AgentPurpose)
	}()
	<-started
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	_, err := dispatcher.Inspect(ctx, Identity{"bob", "two"}, "cars", AgentPurpose)
	close(unblock)
	<-done
	if errors.Is(err, context.DeadlineExceeded) {
		t.Fatal("one slow initialization blocked another user")
	}
}
