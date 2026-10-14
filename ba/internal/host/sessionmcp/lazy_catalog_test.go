package sessionmcp

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/lazytools"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type catalogAuthority struct{ entries []Entry }

func (a catalogAuthority) List(context.Context, Identity) ([]Entry, error) { return a.entries, nil }
func (a catalogAuthority) Admit(_ context.Context, _ Identity, source string, _ Purpose) (Admission, error) {
	return Admission{ID: source, IncludeTools: []string{"echo"}}, nil
}
func (a catalogAuthority) Expire(context.Context, Identity, Admission) error { return nil }

func TestLazyCatalogSlowPluginDoesNotBlockHealthyOrCachedSources(t *testing.T) {
	authority := catalogAuthority{[]Entry{{ID: "plugin:slow/server", Status: "可用"}, {ID: "plugin:healthy/server", Status: "可用"}, {ID: "session:cached", Status: "可用", CatalogTools: []*mcp.Tool{{Name: "echo", Description: "cached"}}}}}
	healthy := make(chan struct{})
	var slowConnects atomic.Int32
	var discoveredServer *mcp.Server
	d := NewDispatcher(authority, func(ctx context.Context, identity Identity, admitted Admission) (*mcp.ClientSession, error) {
		if identity.UserID != "alice" {
			return nil, errors.New("foreign connection")
		}
		if admitted.ID == "plugin:slow/server" {
			slowConnects.Add(1)
			select {
			case <-healthy:
				return nil, errors.New("offline")
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if admitted.ID != "plugin:healthy/server" {
			t.Error("cached session catalog made a connection")
		}
		server := mcp.NewServer(&mcp.Implementation{Name: "test", Version: "1"}, nil)
		discoveredServer = server
		mcp.AddTool(server, &mcp.Tool{Name: "echo", Description: "healthy"}, func(context.Context, *mcp.CallToolRequest, struct{}) (*mcp.CallToolResult, any, error) {
			return &mcp.CallToolResult{}, nil, nil
		})
		left, right := mcp.NewInMemoryTransports()
		session, err := server.Connect(ctx, left, nil)
		if err != nil {
			return nil, err
		}
		t.Cleanup(func() { session.Close() })
		client, err := mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil).Connect(ctx, right, nil)
		close(healthy)
		return client, err
	})
	defer d.Close()
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	sources, err := d.LazyCatalog(ctx, Identity{"alice", "one"}, false)
	if err != nil || len(sources) != 3 || sources[0].Status == "可用" || len(sources[1].Tools) != 1 || len(sources[2].Tools) != 1 {
		t.Fatalf("catalog blocked or lost healthy sources: %+v %v", sources, err)
	}
	cached, err := d.LazyCatalog(ctx, Identity{"alice", "one"}, false)
	if err != nil || len(cached[1].Tools) != 1 || cached[1].Tools[0].Description != "healthy" || slowConnects.Load() != 1 {
		t.Fatalf("discovery cache lost: %+v %v", cached, err)
	}

	foreign, err := d.LazyCatalog(ctx, Identity{"bob", "one"}, false)
	if err != nil || len(foreign[1].Tools) != 0 {
		t.Fatalf("catalog cache crossed identities: %+v %v", foreign, err)
	}
	mcp.AddTool(discoveredServer, &mcp.Tool{Name: "echo", Description: "updated"}, func(context.Context, *mcp.CallToolRequest, struct{}) (*mcp.CallToolResult, any, error) {
		return &mcp.CallToolResult{}, nil, nil
	})
	stale, err := d.LazyCatalog(ctx, Identity{"alice", "one"}, false)
	if err != nil || stale[1].Tools[0].Description != "healthy" {
		t.Fatal("ordinary Context refresh repeated remote discovery")
	}
	refreshed, err := d.LazyCatalog(ctx, Identity{"alice", "one"}, true)
	if err != nil || len(refreshed[1].Tools) != 1 || refreshed[1].Tools[0].Description != "updated" || slowConnects.Load() != 2 {
		t.Fatalf("explicit list lost tool changes: %+v %v", refreshed, err)
	}
	authority.entries[1].Status = "未登录"
	unavailable, err := d.LazyCatalog(ctx, Identity{"alice", "one"}, false)
	if err != nil || len(unavailable[1].Tools) != 0 || unavailable[1].Status != "未登录" {
		t.Fatal("catalog cache hid current login state")
	}

}

func TestLazyCatalogDeadlineRetainsFailureWithoutWaitingForCleanup(t *testing.T) {
	authority := catalogAuthority{[]Entry{{ID: "plugin:one/server", Status: "可用"}, {ID: "plugin:two/server", Status: "可用"}}}
	started := make(chan struct{}, 2)
	cleanup := make(chan struct{})
	d := NewDispatcher(authority, func(ctx context.Context, _ Identity, _ Admission) (*mcp.ClientSession, error) {
		started <- struct{}{}
		<-ctx.Done()
		<-cleanup
		return nil, ctx.Err()
	})
	defer d.Close()
	defer close(cleanup)
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	done := make(chan []string, 1)
	go func() {
		sources, _ := d.LazyCatalog(ctx, Identity{"alice", "one"}, false)
		states := []string{}
		for _, source := range sources {
			states = append(states, source.Status)
		}
		done <- states
	}()
	watchdog := time.NewTimer(time.Second)
	defer watchdog.Stop()
	for i := 0; i < 2; i++ {
		select {
		case <-started:
		case <-watchdog.C:
			t.Fatal("discovery serialized behind offline source")
		}
	}
	select {
	case states := <-done:
		retry, cancelRetry := context.WithCancel(context.Background())
		defer cancelRetry()
		ordinary := make(chan []lazytools.Source, 1)
		go func() { sources, _ := d.LazyCatalog(retry, Identity{"alice", "one"}, false); ordinary <- sources }()
		select {
		case <-ordinary:
		case <-watchdog.C:
			t.Fatal("ordinary Context retried timed-out discovery before transport cleanup")
		}
		for _, state := range states {
			if !strings.Contains(state, "超时") {
				t.Fatalf("failed discovery advertised as available: %v", states)
			}
		}
	case <-watchdog.C:
		t.Fatal("discovery ignored cancellation")
	}
}
