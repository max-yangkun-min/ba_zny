package tools

import (
	"context"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/host/lazytools"
	"github.com/blade-hq/blade-agent/ba/internal/host/platformtools"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
)

func (d *Dispatcher) lazyCall(ctx context.Context, name string, input map[string]any) loop.ToolResult {
	if d.spec.Mode != "executing" {
		return toolError("规划模式不能调用按需工具")
	}
	if name == "lazy:list" {
		if len(input) != 0 {
			return toolError("list 不接受参数")
		}
		if d.api == nil {
			return toolError("工具目录暂不可用")
		}
		lookup := d.lookup
		lookup.RuntimeType = d.spec.RuntimeType
		sources, _ := d.api.LazyCatalog(ctx, lookup, true)
		return loop.ToolResult{Output: lazytools.Text(sources)}
	}
	if name != "lazy:inspect" && name != "lazy:run" {
		return toolError("未知按需工具入口")
	}
	for key := range input {
		if key != "tool" && !(name == "lazy:run" && (key == "arguments" || key == "files")) {
			return toolError("请仅传入 tool，以及调用时的 arguments 和可选 files")
		}
	}
	id := textArg(input, "tool")
	source, tool, err := lazytools.Parse(id)
	if err != nil {
		return toolError(err.Error())
	}
	if name == "lazy:run" {
		if _, ok := input["arguments"].(map[string]any); !ok {
			return toolError("arguments 必须是对象")
		}
	}
	if strings.HasPrefix(source, "platform:") {
		if d.spec.RuntimeType != "sandbox" {
			return toolError("平台工具仅支持沙盒会话")
		}
		if _, exists := input["files"]; exists {
			return toolError("平台工具不使用 files，请按工具参数传递文件")
		}
		domain := strings.TrimPrefix(source, "platform:")
		if name == "lazy:inspect" {
			definition, err := platformtools.Inspect(domain)
			if err != nil {
				return toolError(err.Error())
			}
			for _, candidate := range definition.Tools {
				if candidate.Name == tool {
					return jsonResult(lazytools.Tool{Tool: id, Description: candidate.Description, InputSchema: candidate.InputSchema})
				}
			}
			return toolError("未知平台工具: " + id)
		}
		return d.platformRun(ctx, domain, tool, input["arguments"].(map[string]any))
	}
	if !strings.HasPrefix(source, "plugin:") && !strings.HasPrefix(source, "session:") {
		return toolError("未知工具来源")
	}
	if d.api == nil {
		return toolError("插件服务暂不可用")
	}
	if name == "lazy:inspect" {
		definition, err := d.api.InspectLazy(ctx, d.lookup, source, tool, id)
		if err != nil {
			return toolError(err.Error())
		}
		return jsonResult(definition)
	}
	args := map[string]any{"source": source, "tool": tool, "arguments": input["arguments"]}
	if files, exists := input["files"]; exists {
		args["files"] = files
	}
	return d.pluginCall(ctx, "run", args)
}
