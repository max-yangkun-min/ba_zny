package sessionmcp

import (
	"context"
	"errors"
	"sort"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/lazytools"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// LazyCatalog projects current admitted tools without exposing schemas or credentials.
func (d *Dispatcher) LazyCatalog(ctx context.Context, identity Identity, refresh bool) ([]lazytools.Source, error) {
	entries, err := d.List(ctx, identity)
	if err != nil {
		return nil, err
	}
	sources := make([]lazytools.Source, len(entries))
	// Discovery is optional context, not a reason to hold up the next model turn.
	// One shared budget bounds the whole catalog even with many offline plugins.
	discovery, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	slots := make(chan struct{}, 4)
	type discoveryResult struct {
		index  int
		source lazytools.Source
	}
	results := make(chan discoveryResult, len(entries))
	pending := 0
	pendingKeys := make(map[int]connectionKey)
	for index, entry := range entries {
		sources[index] = lazytools.Source{ID: entry.ID, Description: entry.Description, Status: entry.Status, Tools: []lazytools.Tool{}}
		if entry.Status != "可用" {
			continue
		}
		if strings.HasPrefix(entry.ID, "session:") {
			sources[index].Tools = lazySummaries(entry.ID, entry.CatalogTools)
			continue
		}
		cached, key, cacheErr := d.cachedLazyTools(ctx, identity, entry.ID, refresh)
		if cacheErr != nil {
			sources[index].Status = "暂时不可用"
			continue
		}
		if cached != nil {
			sources[index].Tools = cached
			if !refresh {
				continue
			}
		}
		pending++
		pendingKeys[index] = key
		sources[index].Status = "工具发现超时，请用 lazy_tool_list 刷新"
		go func(index int, entry Entry, source lazytools.Source, key connectionKey) {
			defer func() { results <- discoveryResult{index, source} }()
			select {
			case slots <- struct{}{}:
				defer func() { <-slots }()
			case <-discovery.Done():
				source.Status = "工具发现超时，请用 lazy_tool_list 刷新"
				return
			}
			tools, err := d.inspect(discovery, identity, entry.ID, AgentPurpose, 30*time.Second)
			if err != nil {
				if !errors.Is(discovery.Err(), context.Canceled) {
					d.cacheCatalogFailure(key, err)
				}
				source.Status = "暂时不可用"
				if discovery.Err() != nil {
					source.Status = "工具发现超时，请用 lazy_tool_list 刷新"
				}
				return
			}
			source.Status = "可用"
			source.Tools = lazySummaries(entry.ID, tools)
		}(index, entry, sources[index], key)
	}
	// Do not wait for transport teardown, which can outlive cancellation.
	// Workers only send owned results, so late cleanup cannot mutate this snapshot.
	for pending > 0 {
		select {
		case result := <-results:
			sources[result.index] = result.source
			pending--
			delete(pendingKeys, result.index)
		case <-discovery.Done():
			if errors.Is(discovery.Err(), context.DeadlineExceeded) {
				for _, key := range pendingKeys {
					d.cacheCatalogFailure(key, discovery.Err())
				}
			}
			return sources, nil
		}
	}
	return sources, nil
}
func lazySummaries(source string, tools []*mcp.Tool) []lazytools.Tool {
	summaries := make([]lazytools.Tool, 0, len(tools))
	for _, tool := range tools {
		description := tool.Description
		if description == "" {
			description = tool.Name
		}
		summaries = append(summaries, lazytools.Tool{Tool: lazytools.ID(source, tool.Name), Description: lazytools.ShortDescription(description)})
	}
	sort.Slice(summaries, func(i, j int) bool { return summaries[i].Tool < summaries[j].Tool })
	return summaries
}

// The existing pool owns discovery data. Identity/revision changes and idle
// retirement invalidate it together with the underlying connection.
func (d *Dispatcher) cachedLazyTools(ctx context.Context, identity Identity, source string, refresh bool) ([]lazytools.Tool, connectionKey, error) {
	admitted, err := d.admitted(ctx, identity, source, AgentPurpose)
	if err != nil {
		return nil, connectionKey{}, err
	}
	key := connectionID(identity, admitted)
	d.mu.Lock()
	entry := d.connections[key]
	if entry == nil || entry.retired || entry.catalog == nil {
		failure, failed := d.catalogFailures[key]
		if failed && !time.Now().Before(failure.expires) {
			delete(d.catalogFailures, key)
			failed = false
		}
		d.mu.Unlock()
		if failed && !refresh {
			return nil, key, failure.err
		}
		return nil, key, nil
	}
	catalog := make([]lazytools.Tool, len(entry.catalog))
	copy(catalog, entry.catalog)
	d.mu.Unlock()
	tools := catalog[:0]
	for _, tool := range catalog {
		_, name, err := lazytools.Parse(tool.Tool)
		if err == nil && visibleTool(admitted, name) {
			tools = append(tools, tool)
		}
	}
	return tools, key, nil
}

// Failed discovery is optional context, not a reason to reconnect every turn.
// Explicit list bypasses this short backoff; ordinary inspect/run are unaffected.
type catalogFailure struct {
	err     error
	expires time.Time
}

func (d *Dispatcher) cacheCatalogFailure(key connectionKey, err error) {
	if errors.Is(err, context.Canceled) {
		return
	}
	expires := time.Now().Add(time.Minute)
	d.mu.Lock()
	if d.closed {
		d.mu.Unlock()
		return
	}
	if d.catalogFailures == nil {
		d.catalogFailures = make(map[connectionKey]catalogFailure)
	}
	d.catalogFailures[key] = catalogFailure{err, expires}
	d.mu.Unlock()
	time.AfterFunc(time.Minute, func() {
		d.mu.Lock()
		if failure, exists := d.catalogFailures[key]; exists && failure.expires.Equal(expires) {
			delete(d.catalogFailures, key)
		}
		d.mu.Unlock()
	})
}
