package sessionmcp

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type observedCatalogAuthority struct{ revoked, removed atomic.Bool }

func (a *observedCatalogAuthority) List(context.Context, Identity) ([]Entry, error) {
	return []Entry{{ID: "session:one", Status: "可用"}}, nil
}
func (a *observedCatalogAuthority) Admit(_ context.Context, id Identity, source string, _ Purpose) (Admission, error) {
	if a.revoked.Load() || (a.removed.Load() && source == "session:one") {
		return Admission{}, errors.New("revoked")
	}
	return Admission{ID: source, Transport: "streamable-http", URL: "https://example.com/mcp", BearerToken: id.UserID}, nil
}
func (*observedCatalogAuthority) Expire(context.Context, Identity, Admission) error { return nil }

func awaitCatalog(t *testing.T, condition func() bool) {
	t.Helper()
	deadline := time.NewTimer(3 * time.Second)
	defer deadline.Stop()
	tick := time.NewTicker(time.Millisecond)
	defer tick.Stop()
	for !condition() {
		select {
		case <-deadline.C:
			t.Fatal("catalog did not converge")
		case <-tick.C:
		}
	}
}

func TestCatalogObservationPollNotificationAndFailure(t *testing.T) {
	ctx := context.Background()
	identity := Identity{"alice", "one"}
	authority := &observedCatalogAuthority{}
	server := mcp.NewServer(&mcp.Implementation{Name: "catalog", Version: "1"}, nil)
	var lists atomic.Int32
	var fail atomic.Bool
	var block atomic.Pointer[chan struct{}]
	server.AddReceivingMiddleware(func(next mcp.MethodHandler) mcp.MethodHandler {
		return func(ctx context.Context, method string, request mcp.Request) (mcp.Result, error) {
			if method == "tools/list" {
				lists.Add(1)
				if wait := block.Load(); wait != nil {
					select {
					case <-*wait:
					case <-ctx.Done():
						return nil, ctx.Err()
					}
				}
				if fail.Load() {
					return nil, errors.New("offline")
				}
			}
			return next(ctx, method, request)
		}
	})
	setTool := func(description string) {
		server.AddTool(&mcp.Tool{Name: "search", Description: description, InputSchema: map[string]any{"type": "object"}}, func(context.Context, *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			return &mcp.CallToolResult{}, nil
		})
	}
	setTool("old instructions")
	d := NewDispatcher(authority, func(ctx context.Context, id Identity, admitted Admission) (*mcp.ClientSession, error) {
		left, right := mcp.NewInMemoryTransports()
		ss, err := server.Connect(ctx, left, nil)
		if err != nil {
			return nil, err
		}
		t.Cleanup(func() { _ = ss.Close() })
		return InvocationClient(id, admitted).Connect(ctx, right, nil)
	})
	defer d.Close()
	version := func() string {
		sources, err := d.ContextCatalog(ctx, identity)
		if err != nil || len(sources) != 1 || len(sources[0].Tools) != 0 {
			t.Fatalf("context leaked definitions or failed: %+v %v", sources, err)
		}
		return sources[0].ToolsVersion
	}
	_ = version()
	awaitCatalog(t, func() bool { return version() != "" })
	waitIdle := func() {
		awaitCatalog(t, func() bool {
			d.catalogs.mu.Lock()
			defer d.catalogs.mu.Unlock()
			for _, entry := range d.catalogs.entries {
				if entry.refreshing {
					return false
				}
			}
			return true
		})
	}
	waitIdle()
	first := version()
	for i := 0; i < 5; i++ {
		if version() != first {
			t.Fatal("unchanged Context changed the catalog version")
		}
	}
	if lists.Load() != 1 {
		t.Fatal("Context loads repeated remote discovery")
	}
	admitted, _ := authority.Admit(ctx, identity, "session:one", AgentPurpose)
	key := catalogKey(identity, admitted)
	// Fire the real periodic timer now, without waiting half an hour.
	d.catalogs.mu.Lock()
	d.catalogs.entries[key].timer.Reset(0)
	d.catalogs.mu.Unlock()
	awaitCatalog(t, func() bool { return lists.Load() >= 2 })
	awaitCatalog(t, func() bool {
		d.catalogs.mu.Lock()
		defer d.catalogs.mu.Unlock()
		return !d.catalogs.entries[key].refreshing
	})
	if version() != first {
		t.Fatal("poll with unchanged definitions changed the version")
	}
	setTool("new instructions: use from_ids")
	awaitCatalog(t, func() bool { return version() != first })
	waitIdle()
	updated := version()

	fail.Store(true)
	d.catalogs.refresh(key)
	if version() != updated {
		t.Fatal("failed poll discarded the last successful version")
	}
	fail.Store(false)
	// Notifications during a refresh must schedule another check, not get lost.
	blocked := make(chan struct{})
	block.Store(&blocked)
	started := lists.Load()
	d.catalogs.invalidate(identity, admitted)
	awaitCatalog(t, func() bool { return lists.Load() > started })
	d.catalogs.invalidate(identity, admitted)
	close(blocked)
	block.Store(nil)
	awaitCatalog(t, func() bool { return lists.Load() >= started+2 })

	waitIdle()
	alias, _ := authority.Admit(ctx, identity, "session:surviving-alias", AgentPurpose)
	d.catalogs.watch(identity, alias)
	authority.removed.Store(true)
	beforeAlias := lists.Load()
	d.catalogs.refresh(key)
	if lists.Load() != beforeAlias+1 {
		t.Fatal("removing the original alias stopped polling the surviving source")
	}
	authority.revoked.Store(true)
	before := lists.Load()
	d.catalogs.refresh(key)
	if lists.Load() != before {
		t.Fatal("background poll bypassed fresh admission")
	}
	_ = d.Close()
	if len(d.catalogs.entries) != 0 {
		t.Fatal("closed observer retained subscriptions")
	}
	d.catalogs.refresh(key)
}

func TestCatalogGroupsOnlyEquivalentEndpointScopes(t *testing.T) {
	a := Admission{ID: "plugin:first/server", Transport: "streamable-http", URL: "https://example.com/mcp", Headers: map[string]string{"X-Tenant": "one"}}
	id := Identity{"alice", "one"}
	key := catalogKey(id, a)
	b := a
	b.ID = "plugin:alias/server"
	if catalogKey(id, b) != key {
		t.Fatal("equivalent endpoint aliases did not cluster")
	}
	for _, mutate := range []func(*Identity, *Admission){
		func(id *Identity, _ *Admission) { id.UserID = "bob" },
		func(id *Identity, _ *Admission) { id.SessionID = "two" },
		func(_ *Identity, a *Admission) { a.BearerToken = "another" },
		func(_ *Identity, a *Admission) { a.Headers = map[string]string{"X-Tenant": "two"} },
		func(_ *Identity, a *Admission) { a.IncludeTools = []string{"restricted"} },
		func(_ *Identity, a *Admission) { a.FixedArguments = map[string]any{"connection_id": "other"} },
	} {
		otherID, other := id, a
		mutate(&otherID, &other)
		if catalogKey(otherID, other) == key {
			t.Fatal("different authority scopes shared a catalog")
		}
	}
	d := NewDispatcher(&observedCatalogAuthority{}, nil)
	defer d.Close()
	d.catalogs.observe(id, a, []*mcp.Tool{})
	if d.catalogs.watch(id, b) == "" || len(d.catalogs.entries) != 1 {
		t.Fatal("endpoint aliases did not share an observation")
	}
	d.catalogs.entries[key].lastUsed = time.Now().Add(-time.Hour)
	d.catalogs.refresh(key)
	if len(d.catalogs.entries) != 0 {
		t.Fatal("inactive endpoint kept polling")
	}
	// Re-watching after idle eviction or bearer rotation retains the last known
	// version instead of flipping back to empty ("") while async refresh runs.
	expectedVersion := d.catalogs.watch(id, a)
	if expectedVersion == "" {
		t.Fatal("idle eviction discarded last known version")
	}
	rotated := a
	rotated.BearerToken = "rotated-secret-token"
	rotated.CredentialRevision = "cred-rev-2"
	if got := d.catalogs.watch(id, rotated); got != expectedVersion {
		t.Fatalf("token rotation lost retained version: got %q, want %q", got, expectedVersion)
	}
}
