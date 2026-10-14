package sessionmcp

import (
	"context"
	"fmt"

	"github.com/blade-hq/blade-agent/ba/internal/host/lazytools"
	"golang.org/x/sync/errgroup"
)

// SearchCatalog is called once by each executing tool dispatcher. Source
// metadata and live schemas share the existing authority and Inspect path.
func (d *Dispatcher) SearchCatalog(ctx context.Context, identity Identity) ([]lazytools.Source, error) {
	entries, err := d.List(ctx, identity)
	if err != nil {
		return nil, err
	}
	sources := make([]lazytools.Source, len(entries))
	work, discovery := errgroup.WithContext(ctx)
	for index, entry := range entries {
		sources[index] = lazytools.Source{ID: entry.ID, Description: entry.Description, Status: entry.Status}
		if entry.Status != "可用" {
			continue
		}
		work.Go(func() error {
			tools, err := d.Inspect(discovery, identity, entry.ID, AgentPurpose)
			if err != nil {
				return fmt.Errorf("%s 工具发现失败: %w", entry.ID, err)
			}
			for _, tool := range tools {
				sources[index].Tools = append(sources[index].Tools, lazytools.Tool{Tool: lazytools.ID(entry.ID, tool.Name), Description: tool.Description, InputSchema: tool.InputSchema})
			}
			return nil
		})
	}
	if err := work.Wait(); err != nil {
		return nil, err
	}
	return sources, ctx.Err()
}
