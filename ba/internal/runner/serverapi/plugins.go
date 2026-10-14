package serverapi

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/lazytools"
	"github.com/blade-hq/blade-agent/ba/internal/host/platformtools"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// EnablePluginGateway connects the runner directly to the Go domain service.
// The Python query API remains responsible for its existing business queries.
func (c *Client) EnablePluginGateway(url string) { c.pluginURL = strings.TrimRight(url, "/") }
func (c *Client) plugin(ctx context.Context, lookup Lookup, operation string, source, tool string, args map[string]any, out any, files ...any) error {
	if c.pluginURL == "" {
		return errors.New("插件服务暂时不可用")
	}
	gateway := *c
	gateway.baseURL = c.pluginURL
	timeout := 30 * time.Second
	if operation == "lazy-catalog" {
		timeout = 40 * time.Second
	}
	requestCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	input := map[string]any{"session_id": lookup.SessionID, "source": source, "tool": tool, "arguments": args}
	if len(files) > 0 {
		input["files"] = files[0]
	}
	return gateway.post(requestCtx, "/api/internal/runner/plugins/"+operation, input, out)
}
func (c *Client) CallPlugin(ctx context.Context, lookup Lookup, operation string, args map[string]any) (sessionmcp.Result, error) {
	source, _ := args["source"].(string)
	tool, _ := args["tool"].(string)
	arguments, _ := args["arguments"].(map[string]any)
	if operation == "run" {
		if arguments == nil {
			return sessionmcp.Result{}, errors.New("arguments 必须是对象")
		}
		var result sessionmcp.Result
		err := c.plugin(ctx, lookup, operation, source, tool, arguments, &result, args["files"])
		return result, err
	}
	var value json.RawMessage
	err := c.plugin(ctx, lookup, operation, source, "", nil, &value)
	return sessionmcp.Result{Output: string(value)}, err
}

func (c *Client) installSessionTools(ctx context.Context, lookup Lookup, mode string, tools *[]json.RawMessage, names *map[string]string) error {
	if mode != "executing" {
		return nil
	}
	var definitions sessionmcp.SessionToolDefinitions
	if err := c.plugin(ctx, lookup, "session-tools", "", "", nil, &definitions); err != nil {
		return err
	}
	if *names == nil {
		*names = map[string]string{}
	}
	*tools = append(*tools, definitions.Tools...)
	for name, runtime := range definitions.ToolNames {
		(*names)[name] = runtime
	}
	return nil
}
func (c *Client) LazyCatalog(ctx context.Context, lookup Lookup, refresh bool) ([]lazytools.Source, error) {
	sources := []lazytools.Source{}
	if lookup.RuntimeType == "sandbox" {
		for _, domain := range platformtools.Catalog {
			source := lazytools.Source{ID: "platform:" + domain.Name, Description: domain.Description, Status: "可用", Tools: []lazytools.Tool{}}
			for _, tool := range domain.Tools {
				source.Tools = append(source.Tools, lazytools.Tool{Tool: lazytools.ID(source.ID, tool.Name), Description: tool.Description})
			}
			sources = append(sources, source)
		}
	}
	var dynamic []lazytools.Source
	if err := c.plugin(ctx, lookup, "lazy-catalog", "", "", map[string]any{"refresh": refresh}, &dynamic); err != nil {
		// Static platform tools remain usable during a plugin service outage.
		sources = append(sources, lazytools.Source{ID: "plugin", Description: "插件和会话 MCP 目录", Status: "暂时不可用", Tools: []lazytools.Tool{}})
		return sources, err
	}
	return append(sources, dynamic...), nil
}
func (c *Client) lazyAtom(ctx context.Context, lookup Lookup) Atom {
	sources, _ := c.LazyCatalog(ctx, lookup, false)
	content := lazytools.Text(sources)
	digest := sha256.Sum256([]byte(content))
	return Atom{Name: "lazy_tool_catalog", Order: 54, Status: "present", UpdateFormat: "snapshot", InjectionPolicy: "refresh", Value: &ContextValue{
		Content: content, Source: map[string]any{"kind": "runtime-context", "key": "lazy_tool_catalog", "form": "diff", "version": hex.EncodeToString(digest[:])}, Display: map[string]any{"title": "可用工具"},
	}}
}
func (c *Client) InspectLazy(ctx context.Context, lookup Lookup, source, name, id string) (lazytools.Tool, error) {
	var tools []*mcp.Tool
	if err := c.plugin(ctx, lookup, "inspect", source, "", nil, &tools); err != nil {
		return lazytools.Tool{}, err
	}
	for _, tool := range tools {
		if tool.Name == name {
			return lazytools.Tool{Tool: id, Description: tool.Description, InputSchema: tool.InputSchema}, nil
		}
	}
	return lazytools.Tool{}, errors.New("工具未对当前会话开放")
}
func lazyDefinitions(mode string) ([]json.RawMessage, map[string]string) {
	if mode != "executing" {
		return nil, nil
	}
	definitions := []struct {
		name, description string
		properties        map[string]any
		required          []string
	}{
		{"list", "Refresh the available lazy tool catalog and source login status. Descriptions are summaries; inspect returns full parameters. Large catalogs explicitly report truncation.", map[string]any{}, []string{}},
		{"inspect", "Get the description and full inputSchema of one tool from lazy_tool_catalog. Inspect before first use; reuse parameters already in context.", map[string]any{"tool": map[string]any{"type": "string"}}, []string{"tool"}},
		{"run", "Call a tool by its full catalog identifier. Current user and session are supplied by the platform. Cite only the supplied evidence labels [n] in your answer; keep their numbers unchanged, including when forwarding a child answer. Arguments contain business parameters only. For plugin tools supporting file transfer, use files.read for session-relative input paths and files.write for an output filename.", map[string]any{"tool": map[string]any{"type": "string"}, "arguments": map[string]any{"type": "object"}, "files": map[string]any{"type": "object", "properties": map[string]any{"read": map[string]any{"type": "array", "maxItems": 8, "items": map[string]any{"type": "string"}}, "write": map[string]any{"type": "string"}}, "additionalProperties": false}}, []string{"tool", "arguments"}},
	}
	names := map[string]string{}
	var tools []json.RawMessage
	for _, definition := range definitions {
		llmName := "lazy_tool_" + definition.name
		// required 必须是数组：nil 切片会被 json.Marshal 写成 null，而部分上游
		//（如 deepseek）拒绝 null，整个请求 400。无必填参数时也要发 []。
		required := definition.required
		if required == nil {
			required = []string{}
		}
		encoded, _ := json.Marshal(map[string]any{"type": "function", "function": map[string]any{"name": llmName, "description": definition.description, "parameters": map[string]any{"type": "object", "properties": definition.properties, "required": required, "additionalProperties": false}}})
		tools = append(tools, encoded)
		names[llmName] = "lazy:" + definition.name
	}
	return tools, names
}
func installLazyDefinitions(mode string, tools *[]json.RawMessage, names *map[string]string) {
	definitions, mapping := lazyDefinitions(mode)
	if *names == nil {
		*names = map[string]string{}
	}
	*tools = append(*tools, definitions...)
	for name, runtime := range mapping {
		(*names)[name] = runtime
	}
}
