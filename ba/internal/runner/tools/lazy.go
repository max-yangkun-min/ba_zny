package tools

import (
	"context"
	"math"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/host/lazytools"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
)

func (d *Dispatcher) lazyCall(ctx context.Context, name string, input map[string]any) loop.ToolResult {
	if d.spec.Mode != "executing" {
		return toolError("规划模式不能调用按需工具")
	}
	if name == "lazy:search" {
		for key := range input {
			if key != "query" && key != "limit" {
				return toolError("search 仅接受 query 和可选 limit")
			}
		}
		query := textArg(input, "query")
		if query == "" {
			return toolError("query 必须是非空字符串")
		}
		limit := 8
		if raw, exists := input["limit"]; exists {
			number, ok := raw.(float64)
			if !ok || math.IsNaN(number) || math.IsInf(number, 0) || number != math.Trunc(number) || number < 1 || number > 32 {
				return toolError("limit 必须是 1 到 32 的整数")
			}
			limit = int(number)
		}
		if d.api == nil {
			return toolError("工具搜索暂不可用")
		}
		lookup := d.lookup
		lookup.RuntimeType = d.spec.RuntimeType
		d.lazyMu.Lock()
		defer d.lazyMu.Unlock()
		if d.lazySources == nil {
			sources, err := d.api.LazyTools(ctx, lookup, d.spec.ToolNames)
			if err != nil {
				return toolError(err.Error())
			}
			d.lazySources = sources
		}
		matches := lazytools.Search(d.lazySources, query, limit)
		unavailable := []map[string]string{}
		for _, source := range d.lazySources {
			if source.Status != "可用" {
				unavailable = append(unavailable, map[string]string{"source": source.ID, "status": source.Status})
			}
		}
		return jsonResult(map[string]any{"tools": matches, "unavailable_sources": unavailable})
	}

	if name != "lazy:run" {
		return toolError("未知按需工具入口")
	}
	for key := range input {
		if key != "tool" && key != "arguments" && key != "files" {
			return toolError("请仅传入 tool，以及调用时的 arguments 和可选 files")
		}
	}
	id := textArg(input, "tool")
	source, tool, err := lazytools.Parse(id)
	if err != nil {
		return toolError(err.Error())
	}
	if name := lazytools.EagerNames(d.spec.ToolNames)[id]; name != "" {
		return toolError("该工具已直接提供，请使用 " + name + " 调用")
	}
	if _, ok := input["arguments"].(map[string]any); !ok {
		return toolError("arguments 必须是对象")
	}
	if strings.HasPrefix(source, "platform:") {
		if d.spec.RuntimeType != "sandbox" {
			return toolError("平台工具仅支持沙盒会话")
		}
		if _, exists := input["files"]; exists {
			return toolError("平台工具不使用 files，请按工具参数传递文件")
		}
		domain := strings.TrimPrefix(source, "platform:")
		return d.platformRun(ctx, domain, tool, input["arguments"].(map[string]any))
	}
	if !strings.HasPrefix(source, "plugin:") && !strings.HasPrefix(source, "session:") {
		return toolError("未知工具来源")
	}
	if d.api == nil {
		return toolError("插件服务暂不可用")
	}
	args := map[string]any{"source": source, "tool": tool, "arguments": input["arguments"]}
	if files, exists := input["files"]; exists {
		args["files"] = files
	}
	return d.pluginRun(ctx, args)
}
