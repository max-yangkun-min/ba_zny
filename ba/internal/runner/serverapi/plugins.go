package serverapi

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/host/lazytools"
	"github.com/blade-hq/blade-agent/ba/internal/host/platformtools"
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
	requestCtx, cancel := context.WithTimeout(ctx, sessionmcp.RequestTimeout(operation))
	defer cancel()
	input := map[string]any{"session_id": lookup.SessionID, "source": source, "tool": tool, "arguments": args, "invocation": sessionmcp.InvocationFromContext(ctx)}
	if len(files) > 0 {
		input["files"] = files[0]
	}
	return gateway.post(requestCtx, "/api/internal/runner/plugins/"+operation, input, out)
}
func (c *Client) RunPlugin(ctx context.Context, lookup Lookup, args map[string]any) (sessionmcp.Result, error) {
	source, _ := args["source"].(string)
	tool, _ := args["tool"].(string)
	arguments, _ := args["arguments"].(map[string]any)
	if arguments == nil {
		return sessionmcp.Result{}, errors.New("arguments 必须是对象")
	}
	var result sessionmcp.Result
	err := c.plugin(ctx, lookup, "run", source, tool, arguments, &result, args["files"])
	return result, err
}

func (c *Client) RunProgramTool(ctx context.Context, lookup Lookup, source, tool string, arguments map[string]any) (sessionmcp.Result, error) {
	var result sessionmcp.Result
	err := c.plugin(ctx, lookup, "code-run", source, tool, arguments, &result)
	return result, err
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
func (c *Client) LazySources(ctx context.Context, lookup Lookup) ([]lazytools.Source, error) {
	var sources []lazytools.Source
	err := c.plugin(ctx, lookup, "catalog-context", "", "", nil, &sources)
	platform := capabilityPlatformSources(platformSources(true), c.capabilities(ctx, lookup))
	for i := range platform {
		platform[i].Tools = nil
	}
	return append(sources, platform...), err
}

func platformSources(schemas bool) []lazytools.Source {
	sources := []lazytools.Source{}
	for _, domain := range platformtools.Catalog {
		source := lazytools.Source{ID: "platform:" + domain.Name, Description: domain.Description, Status: "可用"}
		for _, tool := range domain.Tools {
			source.Tools = append(source.Tools, lazytools.Tool{Tool: lazytools.ID(source.ID, tool.Name), Description: tool.Description, InputSchema: tool.InputSchema, OutputSchema: tool.OutputSchema})
		}
		source.ToolsVersion = lazytools.DefinitionVersion(source.Tools)
		if !schemas {
			source.Tools = nil
		}
		sources = append(sources, source)
	}
	return sources
}
func (c *Client) LazyTools(ctx context.Context, lookup Lookup, active map[string]string) ([]lazytools.Source, error) {
	var sources []lazytools.Source
	if err := c.plugin(ctx, lookup, "search-catalog", "", "", nil, &sources); err != nil {
		return nil, err
	}
	sources = append(sources, capabilityPlatformSources(platformSources(true), c.capabilities(ctx, lookup))...)
	eager := lazytools.EagerNames(active)
	for i := range sources {
		for j := range sources[i].Tools {
			tool := &sources[i].Tools[j]
			tool.DirectName = eager[tool.Tool]
		}
	}
	return sources, nil
}

func isToolDisabled(disabled []string, candidates ...string) bool {
	if len(disabled) == 0 {
		return false
	}
	blocked := make(map[string]bool, len(disabled)*2)
	for _, name := range disabled {
		blocked[name] = true
		if !strings.Contains(name, ":") {
			blocked["builtin:"+name] = true
		}
	}
	for _, candidate := range candidates {
		if blocked[candidate] {
			return true
		}
	}
	return false
}

func isLazyRuntimeDisabled(disabled []string) bool {
	return isToolDisabled(disabled, "lazy:search", "lazy_tool_search") &&
		isToolDisabled(disabled, "lazy:run", "lazy_tool_run") &&
		isToolDisabled(disabled, "code:run", "code_mode_run")
}

func (c *Client) lazyAtom(ctx context.Context, lookup Lookup, disabled []string) (Atom, error) {
	if isLazyRuntimeDisabled(disabled) {
		return Atom{Name: "lazy_tool_catalog", Order: 54, Status: "absent", UpdateFormat: "diff", InjectionPolicy: "refresh"}, nil
	}
	sources, err := c.LazySources(ctx, lookup)
	if err != nil {
		return Atom{}, err
	}
	sources = FilterPlatformSources(sources, disabled)
	content := lazytools.Text(sources)
	return Atom{Name: "lazy_tool_catalog", Order: 54, Status: "present", UpdateFormat: "diff", InjectionPolicy: "refresh", Value: &ContextValue{
		Content: content, Source: map[string]any{"kind": "runtime-context", "key": "lazy_tool_catalog", "form": "diff", "version": lazytools.CatalogVersion(sources)}, Display: map[string]any{"title": "可用工具"},
	}}, nil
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
		{"search", "Search tools from all available sources by capability, returning matching tool identifiers, descriptions, inputSchema/outputSchema and codeName/declaration for TypeScript programs. Use lazy_tool_run to call a match, or code_mode_run to process data with the returned program bindings. Query can include a source name; search is global.", map[string]any{"query": map[string]any{"type": "string"}, "limit": map[string]any{"type": "integer", "minimum": 1, "maximum": 32, "default": 8}}, []string{"query"}},
		{"run", "Call a tool by the full identifier returned by lazy_tool_search. Current user and session are supplied by the platform. Cite only the supplied evidence labels [n] in your answer; keep their numbers unchanged, including when forwarding a child answer. Arguments contain business parameters only. For plugin tools supporting file transfer, use files.read for session-relative input paths and files.write for an output filename.", map[string]any{"tool": map[string]any{"type": "string"}, "arguments": map[string]any{"type": "object"}, "files": map[string]any{"type": "object", "properties": map[string]any{"read": map[string]any{"type": "array", "maxItems": 8, "items": map[string]any{"type": "string"}}, "write": map[string]any{"type": "string"}}, "additionalProperties": false}}, []string{"tool", "arguments"}},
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
	code, _ := json.Marshal(map[string]any{"type": "function", "function": map[string]any{
		"name": "code_mode_run", "description": "Run TypeScript in the sandbox. For a Skill stdio MCP package, first discover attach_skill and pass its sandbox skill_path to bind it. Discover tools with lazy_tool_search and use their exact codeName/declaration in ba.platform, ba.userSkills or ba.lazytools namespace functions. Code is checked with TypeScript strict before any tool runs. Use await, loops and functions to process full tool data; only text(value) and artifact(path) are returned to the model. Every tool Promise must be awaited. Missing output schemas return any; tools with output schemas retain precise types. Default call: {code: \"const result = await ba.lazytools.<namespace>.<method>({...}); text(result);\"}. On precheck_error, fix the reported line/column/contract; optionally explicitly set force:true to attempt execution without precheck blocking. Force never skips real tool validation or permissions. Runtime is limited to five minutes; explicit output to 64 KiB, JSON tool data to 3 MiB (use sandbox file paths for larger tables). Fresh variables each run. Static, dynamic and nested imports or exports are prohibited, including with force. External libraries run through Skill stdio MCP; use discovered platform file tools for file IO.",
		"parameters": map[string]any{"type": "object", "properties": map[string]any{"code": map[string]any{"type": "string"}, "force": map[string]any{"type": "boolean"}}, "required": []string{"code"}, "additionalProperties": false}}})
	tools = append(tools, code)
	names["code_mode_run"] = "code:run"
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

// Dynamic definitions must obey the same session policy as Python-owned tools.
func filterDisabledTools(disabled []string, tools *[]json.RawMessage, names map[string]string) {
	blocked := map[string]bool{}
	for _, name := range disabled {
		blocked[name] = true
		if !strings.Contains(name, ":") {
			blocked["builtin:"+name] = true
		}
	}
	kept := (*tools)[:0]
	for _, tool := range *tools {
		var def struct {
			Function struct {
				Name string `json:"name"`
			} `json:"function"`
		}
		if json.Unmarshal(tool, &def) != nil {
			continue
		}
		name := def.Function.Name
		if blocked[name] || blocked[names[name]] {
			delete(names, name)
			continue
		}
		kept = append(kept, tool)
	}
	*tools = kept
}

// BuiltinKnowledge calls the bundled Hub adapter with server-authenticated identity.
func (c *Client) BuiltinKnowledge(ctx context.Context, id sessionmcp.Identity, method string, params any, result any) error {
	return c.post(ctx, "/internal/runner/knowledge-library", map[string]any{
		"session_id": id.SessionID, "user_id": id.UserID, "method": method, "params": params,
	}, result)
}

// FilterPlatformSources keeps disabled domains out of both context and search.
func FilterPlatformSources(sources []lazytools.Source, disabled []string) []lazytools.Source {
	out := make([]lazytools.Source, 0, len(sources))
	for _, source := range sources {
		blocked := false
		for _, name := range disabled {
			if strings.HasPrefix(source.ID, "platform:") && source.ID == name {
				blocked = true
				break
			}
		}
		if !blocked {
			out = append(out, source)
		}
	}
	return out
}

func capabilityPlatformSources(sources []lazytools.Source, snapshot CapabilitySnapshot) []lazytools.Source {
	has := func(key string) bool {
		for _, value := range snapshot.Capabilities {
			if value == key && snapshot.Status == "known" {
				return true
			}
		}
		return false
	}
	for i := range sources {
		if sources[i].ID != "platform:media" {
			continue
		}
		var tools []lazytools.Tool
		for _, tool := range sources[i].Tools {
			if tool.Tool == "platform:media/image_generate" && !has("image.generate") {
				continue
			}
			if tool.Tool == "platform:media/video_submit" && !has("video.generate") {
				continue
			}
			tools = append(tools, tool)
		}
		sources[i].Tools = tools
		sources[i].Description += "。已有视频任务始终可由原owner查询；新生成须当前资格。"
		if snapshot.Status != "known" {
			sources[i].Description = "生成资格暂时无法确认；可查询原owner的已有图片/视频任务。" + sources[i].Description
		}
		sources[i].ToolsVersion = lazytools.DefinitionVersion(tools)
	}
	return sources
}

// PlatformSourcesForTest exposes the lazy platform catalog so a test can assert
// which tools lazy discovery can reach.
func PlatformSourcesForTest() []lazytools.Source { return platformSources(true) }
