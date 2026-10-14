package serverapi

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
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
	requestCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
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
func (c *Client) pluginAtom(ctx context.Context, lookup Lookup) (Atom, error) {
	var entries []sessionmcp.Entry
	if err := c.plugin(ctx, lookup, "list", "", "", nil, &entries); err != nil {
		return Atom{}, err
	}
	encoded, _ := json.Marshal(entries)
	digest := sha256.Sum256(encoded)
	return Atom{Name: "plugin_catalog", Order: 55, Status: "present", UpdateFormat: "snapshot", InjectionPolicy: "refresh", Value: &ContextValue{
		Content: "Available plugin and session MCP sources and discovered tool names (use plugin_inspect for schemas before plugin_run):\n" + string(encoded),
		Source:  map[string]any{"kind": "runtime-context", "key": "plugin_catalog", "form": "diff", "version": hex.EncodeToString(digest[:])}, Display: map[string]any{"title": "插件能力"},
	}}, nil
}
func pluginDefinitions(mode string) ([]json.RawMessage, map[string]string) {
	if mode != "executing" {
		return nil, nil
	}
	definitions := []struct {
		name, description string
		properties        map[string]any
		required          []string
	}{
		{"list", "List currently available plugin and session MCP sources and their login status.", map[string]any{}, []string{}},
		{"inspect", "Read the tool schemas for a source from the current plugin list.", map[string]any{"source": map[string]any{"type": "string"}}, []string{"source"}},
		{"run", "Call an inspected plugin tool. Cite only the supplied evidence labels [n] in your answer; keep their numbers unchanged, including when forwarding a child answer. Arguments contain business parameters only. To transfer files, use files.read for session-relative input paths and files.write for an output filename.", map[string]any{"source": map[string]any{"type": "string"}, "tool": map[string]any{"type": "string"}, "arguments": map[string]any{"type": "object"}, "files": map[string]any{"type": "object", "properties": map[string]any{"read": map[string]any{"type": "array", "maxItems": 8, "items": map[string]any{"type": "string"}}, "write": map[string]any{"type": "string"}}, "additionalProperties": false}}, []string{"source", "tool", "arguments"}},
	}
	names := map[string]string{}
	var tools []json.RawMessage
	for _, definition := range definitions {
		llmName := "plugin_" + definition.name
		// required 必须是数组：nil 切片会被 json.Marshal 写成 null，而部分上游
		//（如 deepseek）拒绝 null，整个请求 400。无必填参数时也要发 []。
		required := definition.required
		if required == nil {
			required = []string{}
		}
		encoded, _ := json.Marshal(map[string]any{"type": "function", "function": map[string]any{"name": llmName, "description": definition.description, "parameters": map[string]any{"type": "object", "properties": definition.properties, "required": required, "additionalProperties": false}}})
		tools = append(tools, encoded)
		names[llmName] = "plugin:" + definition.name
	}
	return tools, names
}
func installPluginDefinitions(mode string, tools *[]json.RawMessage, names *map[string]string) {
	definitions, mapping := pluginDefinitions(mode)
	if *names == nil {
		*names = map[string]string{}
	}
	*tools = append(*tools, definitions...)
	for name, runtime := range mapping {
		(*names)[name] = runtime
	}
}
