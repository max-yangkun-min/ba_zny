package tools

import (
	"context"
	"fmt"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
)

func (d *Dispatcher) readImage(path, _ string, data []byte) loop.ToolResult {
	if d.spec.Provider.ToolResultImageMode == "disabled" {
		return loop.ToolResult{Output: "已读取图片: " + path + "\n当前配置已禁用图片返回，仅提供文本占位信息。"}
	}
	if !d.spec.Provider.SupportsVision {
		return loop.ToolResult{Output: "已读取图片: " + path + "\n当前模型不支持图片输入，未向模型发送图片内容。图片仍保存在工作区，可切换支持图片的模型后重新读取。"}
	}
	if len(data) > 10*1024*1024 {
		return toolError(fmt.Sprintf("图片文件过大（%d 字节，上限 10MB）: %s", len(data), path))
	}
	asset, err := sessions.PrepareRunnerImage(d.workspace, d.spec.SessionID, data)
	if err != nil {
		return toolError("读取图片内容失败: " + path + ": " + err.Error())
	}
	return loop.ToolResult{
		Output: "已读取图片: " + path,
		ExtraContent: []any{map[string]any{"type": "image_url", "image_url": map[string]any{
			"url":   "/api/sessions/" + d.spec.SessionID + "/media/" + asset.AssetID,
			"width": asset.Width, "height": asset.Height,
			"original_width": asset.OriginalWidth, "original_height": asset.OriginalHeight,
		}}},
	}
}

// ReadInputAttachment uses the same bound execution and live cwd as tools.
// The caller owns image normalization; this boundary never reads host paths.
func (d *Dispatcher) ReadInputAttachment(ctx context.Context, path string) ([]byte, error) {
	const limit = 10 * 1024 * 1024
	data, err := d.execution.ReadFile(ctx, d.resolvePath(path), limit+1)
	if err != nil {
		return nil, err
	}
	// At most limit+1 bytes lets the shared preparer retain its explicit
	// oversized-image note without reading or storing an oversized original.
	return data, nil
}
