package tools

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
)

func (d *Dispatcher) pluginCall(ctx context.Context, name string, args map[string]any) loop.ToolResult {
	if d.spec.Mode != "executing" {
		return toolError("规划模式不能调用插件工具")
	}
	if d.api == nil {
		return toolError("插件服务暂时不可用，请稍后重试")
	}
	result, err := d.api.CallPlugin(ctx, d.lookup, strings.TrimPrefix(name, "plugin:"), args)
	if err != nil {
		var rejected *serverapi.StatusError
		if errors.As(err, &rejected) {
			var response struct {
				Error  string `json:"error"`
				Detail string `json:"detail"`
			}
			if json.Unmarshal([]byte(rejected.Body), &response) == nil {
				message := response.Error
				if message == "" {
					message = response.Detail
				}
				if message != "" {
					return toolError(message)
				}
			}
		}
		return toolError("插件调用未完成，请检查登录状态和服务；提交的操作请先检查结果")
	}
	return loop.ToolResult{Evidence: result.Evidence, PluginPresentation: result.Presentation, Output: result.Output, IsError: result.IsError, ExtraContent: result.ExtraContent, Metadata: result.Metadata}
}
