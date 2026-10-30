package managedconnectors

import (
	"context"
	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
)

// FeishuPolicy 将飞书权限规划与通用绑定和文件传输分离。
type FeishuPolicy interface {
	Authorize(context.Context, pluginconfig.Identity, string, string, Action) (View, error)
	CheckTool(context.Context, pluginconfig.Identity, string, map[string]any) error
	Tools(context.Context, pluginconfig.Identity) ([]string, error)
	UpdateCatalog(*State, map[string]any) bool
	Catalog(context.Context, string, View)
}
