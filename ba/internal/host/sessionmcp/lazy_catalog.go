package sessionmcp

import (
	"context"
	"fmt"
	"strings"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/blade-hq/blade-agent/ba/internal/host/lazytools"
	"golang.org/x/sync/errgroup"
)

// SearchCatalog is called once by each executing tool dispatcher.
// Stdio schemas are collected during installation. Connected local connectors
// refresh a missing version after code edits without asking for another login.
func (d *Dispatcher) SearchCatalog(ctx context.Context, identity Identity) ([]lazytools.Source, error) {
	entries, err := d.List(ctx, identity)
	if err != nil {
		return nil, err
	}
	sources := make([]lazytools.Source, len(entries))
	work, discovery := errgroup.WithContext(ctx)
	for index, entry := range entries {
		sources[index] = lazytools.Source{ID: entry.ID, Description: entry.Description, Status: entry.Status}
		if entry.Status == "暂时不可用" {
			continue
		}
		work.Go(func() (failure error) {
			defer func() {
				if failure != nil && ctx.Err() == nil && entry.IsolateDiscoveryFailure {
					// Preserve the binding for the next search to retry. Do not expose
					// remote errors, which may contain credentials or private URLs.
					sources[index].Status = "暂时不可用"
					sources[index].Tools = nil
					failure = nil
				}
			}()
			var tools []*mcp.Tool
			if cold, ok := d.authority.(interface {
				CachedTools(context.Context, Identity, string) ([]*mcp.Tool, bool, error)
			}); ok {
				cached, handled, err := cold.CachedTools(discovery, identity, entry.ID)
				if err != nil {
					return err
				}
				plugin, _, _ := strings.Cut(strings.TrimPrefix(entry.ID, "plugin:"), "/")
				if handled && cached == nil && entry.Status == "可用" && ValidConnectorName(plugin) {
					if err := d.PreparePluginCatalog(discovery, identity, plugin); err != nil {
						return fmt.Errorf("%s 工具目录更新失败: %w", entry.ID, err)
					}
					cached, handled, err = cold.CachedTools(discovery, identity, entry.ID)
					if err != nil {
						return err
					}
				}
				if handled {
					if cached == nil {
						sources[index].Status = "工具目录尚未准备，请重新启用插件"
						return nil
					}
					sources[index].Status = "可用"
					tools = cached
				}
			}
			if tools == nil {
				if entry.Status != "可用" {
					return nil
				}
				var err error
				tools, err = d.Inspect(discovery, identity, entry.ID, AgentPurpose)
				if err != nil {
					return fmt.Errorf("%s 工具发现失败: %w", entry.ID, err)
				}
			}
			for _, tool := range tools {
				sources[index].Tools = append(sources[index].Tools, lazytools.Tool{Tool: lazytools.ID(entry.ID, tool.Name), Description: tool.Description, InputSchema: tool.InputSchema, OutputSchema: tool.OutputSchema})
			}
			return nil
		})
	}
	if err := work.Wait(); err != nil {
		return nil, err
	}
	return sources, ctx.Err()
}
