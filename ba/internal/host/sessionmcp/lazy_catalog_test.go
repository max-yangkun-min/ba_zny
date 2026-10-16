package sessionmcp

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type catalogAuthority struct{ entries []Entry }

func TestStdioConnectionIncludesColdPreparationBudget(t *testing.T) {
	for _, purpose := range []Purpose{AgentPurpose, ConnectionPurpose, CatalogPurpose} {
		t.Run(string(purpose), func(t *testing.T) {
			d := NewDispatcher(catalogAuthority{}, func(ctx context.Context, _ Identity, _ Admission) (*mcp.ClientSession, error) {
				deadline, ok := ctx.Deadline()
				if !ok || time.Until(deadline) < 110*time.Second {
					t.Error("stdio preparation inherited the short MCP setup deadline")
				}
				return nil, errors.New("fixture finished")
			})
			defer d.Close()
			_, err := d.acquireForPurpose(context.Background(), Identity{"alice", "one"}, Admission{ID: "plugin:demo/local", Transport: "stdio"}, purpose)
			if err == nil {
				t.Fatal("fixture should fail connection")
			}
		})
	}
}

func (a catalogAuthority) List(context.Context, Identity) ([]Entry, error) { return a.entries, nil }
func (a catalogAuthority) Admit(_ context.Context, _ Identity, source string, _ Purpose) (Admission, error) {
	return Admission{ID: source, IncludeTools: []string{"echo"}}, nil
}
func (a catalogAuthority) Expire(context.Context, Identity, Admission) error { return nil }

type cachedCatalogAuthority struct{ catalogAuthority }

func (a cachedCatalogAuthority) CachedTools(_ context.Context, _ Identity, source string) ([]*mcp.Tool, bool, error) {
	if source == "plugin:broken/server" {
		return nil, false, errors.New("插件暂时不可用")
	}
	return []*mcp.Tool{{Name: "echo", InputSchema: map[string]any{"type": "object"}}}, true, nil
}

func TestUnavailableSourceDoesNotHideCachedToolsWithoutConfig(t *testing.T) {
	d := NewDispatcher(cachedCatalogAuthority{catalogAuthority{[]Entry{
		{ID: "plugin:broken/server", Status: "暂时不可用"},
		{ID: "plugin:valid/server", Status: "需要配置"},
	}}}, func(context.Context, Identity, Admission) (*mcp.ClientSession, error) {
		t.Fatal("cached search started a plugin")
		return nil, nil
	})
	defer d.Close()
	catalog, err := d.SearchCatalog(context.Background(), Identity{"alice", "one"})
	if err != nil || len(catalog) != 2 || len(catalog[0].Tools) != 0 || len(catalog[1].Tools) != 1 || catalog[1].Status != "可用" {
		t.Fatalf("unavailable source blocked cached discovery: %+v %v", catalog, err)
	}
}

func TestSearchFailureCancelsWholeDiscovery(t *testing.T) {
	started := make(chan struct{})
	authority := catalogAuthority{[]Entry{{ID: "plugin:slow/server", Status: "可用"}, {ID: "plugin:failed/server", Status: "可用"}}}
	d := NewDispatcher(authority, func(ctx context.Context, _ Identity, admitted Admission) (*mcp.ClientSession, error) {
		if admitted.ID == "plugin:failed/server" {
			<-started
			return nil, errors.New("offline")
		}
		close(started)
		<-ctx.Done()
		return nil, ctx.Err()
	})
	defer d.Close()
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	catalog, err := d.SearchCatalog(ctx, Identity{"alice", "one"})
	if err == nil || catalog != nil {
		t.Fatalf("partial search accepted: %+v %v", catalog, err)
	}
	if ctx.Err() != nil {
		t.Fatal("search did not cancel peers after discovery failed")
	}
}

func TestSearchStartsEverySourceBeforeWaitingForDiscovery(t *testing.T) {
	const count = 8
	entries := make([]Entry, count)
	for i := range entries {
		entries[i] = Entry{ID: fmt.Sprintf("plugin:source%d/server", i), Status: "可用"}
	}
	started := make(chan struct{}, count)
	release := make(chan struct{})
	d := NewDispatcher(catalogAuthority{entries}, func(ctx context.Context, _ Identity, _ Admission) (*mcp.ClientSession, error) {
		started <- struct{}{}
		select {
		case <-release:
			return nil, errors.New("fixture finished")
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	})
	defer d.Close()
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() { _, err := d.SearchCatalog(ctx, Identity{"alice", "one"}); done <- err }()
	for i := 0; i < count; i++ {
		select {
		case <-started:
		case <-ctx.Done():
			t.Fatal("discovery sources were batched behind slow servers")
		}
	}
	close(release)
	if err := <-done; err == nil {
		t.Fatal("fixture failure should fail the entire search")
	}
}
