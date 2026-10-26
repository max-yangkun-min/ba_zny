package tools

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/url"
	"path"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/lazytools"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
	"github.com/google/jsonschema-go/jsonschema"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type skillConnection struct {
	directory string
	manifest  []byte
	tools     map[string]*mcp.Tool
	session   *mcp.ClientSession
}

// The Skill path comes from the sandbox's existing available_skills context.
// Skill code has the same sandbox execution authority as an ordinary Bash call.
func (d *Dispatcher) attachSkill(ctx context.Context, directory string) loop.ToolResult {
	if !path.IsAbs(directory) {
		return toolError("skill_path 必须是沙盒绝对目录")
	}
	directory = path.Clean(directory)
	if err := d.execution.EnsureRunning(ctx); err != nil {
		return environmentError(err)
	}
	if _, err := d.execution.ReadFile(ctx, path.Join(directory, "SKILL.md"), 20000); err != nil {
		return toolError("Skill 目录中未找到 SKILL.md: " + err.Error())
	}
	data, err := d.execution.ReadFile(ctx, path.Join(directory, "mcp.json"), 512<<10)
	if err != nil {
		return toolError(err.Error())
	}
	command, err := skillCommand(data, directory, d.cwd(), d.env)
	if err != nil {
		return toolError(err.Error())
	}
	address, token, err := execution.CodeModeBinding(ctx, d.spec, d.key, d.execution)
	if err != nil {
		return environmentError(err)
	}
	// Dependency preparation belongs to the package launch command, runs in the
	// sandbox and may take longer than ordinary warm metadata requests.
	setup, cancel := context.WithTimeout(ctx, 150*time.Second)
	defer cancel()
	session, err := execution.ConnectSandboxMCP(setup, address, token, command)
	if err != nil {
		return toolError(err.Error())
	}
	defer session.Close()
	result, err := session.ListTools(setup, nil)
	if err != nil {
		return toolError(err.Error())
	}
	all := append([]*mcp.Tool(nil), result.Tools...)
	for result.NextCursor != "" {
		result, err = session.ListTools(setup, &mcp.ListToolsParams{Cursor: result.NextCursor})
		if err != nil {
			return toolError(err.Error())
		}
		all = append(all, result.Tools...)
	}
	digest := sha256.Sum256([]byte(directory))
	source := "skill:" + path.Base(directory) + "-" + hex.EncodeToString(digest[:8])
	entry := &skillConnection{directory: directory, manifest: append([]byte(nil), data...), tools: map[string]*mcp.Tool{}}
	tools := []lazytools.Tool{}
	for _, tool := range all {
		entry.tools[tool.Name] = tool
		tools = append(tools, lazytools.Binding(lazytools.Tool{Tool: lazytools.ID(source, tool.Name), Description: tool.Description, InputSchema: tool.InputSchema, OutputSchema: tool.OutputSchema}))
	}
	d.skillMu.Lock()
	if d.skillMCP == nil {
		d.skillMCP = map[string]*skillConnection{}
	}
	if old := d.skillMCP[source]; old != nil && old.session != nil {
		_ = old.session.Close()
	}
	d.skillMCP[source] = entry
	d.skillMu.Unlock()
	d.lazyMu.Lock()
	if d.discovered == nil {
		d.discovered = map[string]lazytools.Tool{}
	}
	// A changed package replaces its own definitions, including removed tools.
	for id := range d.discovered {
		if s, _, _ := lazytools.Parse(id); s == source {
			delete(d.discovered, id)
		}
	}
	for _, tool := range tools {
		d.discovered[tool.Tool] = tool
	}
	found := false
	for i := range d.lazySources {
		if d.lazySources[i].ID == source {
			d.lazySources[i].Tools = tools
			found = true
		}
	}
	if !found {
		d.lazySources = append(d.lazySources, lazytools.Source{ID: source, Description: "Skill " + directory, Status: "可用", Tools: tools})
	}
	d.lazyMu.Unlock()
	return jsonResult(map[string]any{"source": source, "skill_path": directory, "tools": tools})
}

// skillCommand uses the existing Skill manifest fields. Templates are expanded
// as argv/env values without passing through a shell.
func skillCommand(data []byte, directory, cwd string, baseEnv map[string]string) (execution.StdioCommand, error) {
	var manifest struct {
		Type    string            `json:"type"`
		Command string            `json:"command"`
		Args    []string          `json:"args"`
		Env     map[string]string `json:"env"`
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(data, &fields); err != nil {
		return execution.StdioCommand{}, err
	}
	for _, key := range []string{"type", "args", "env"} {
		if string(fields[key]) == "null" {
			return execution.StdioCommand{}, errors.New("mcp.json " + key + " 不能为 null")
		}
	}
	decoder := json.NewDecoder(strings.NewReader(string(data)))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&manifest); err != nil {
		return execution.StdioCommand{}, err
	}
	if manifest.Type != "" && manifest.Type != "stdio" {
		return execution.StdioCommand{}, errors.New("attach_skill 仅支持 stdio MCP；远程 MCP 请使用会话工具来源")
	}
	if strings.TrimSpace(manifest.Command) == "" {
		return execution.StdioCommand{}, errors.New("mcp.json 缺少 command")
	}
	expand := func(value string) (string, error) {
		value = strings.ReplaceAll(value, "${SKILL_DIR}", directory)
		value = strings.ReplaceAll(value, "${SESSION_DIR}", cwd)
		if strings.Contains(value, "${") || strings.ContainsRune(value, 0) {
			return "", errors.New("mcp.json 含不支持的模板或 NUL")
		}
		return value, nil
	}
	command, err := expand(manifest.Command)
	if err != nil {
		return execution.StdioCommand{}, err
	}
	if strings.HasPrefix(command, "./") {
		command = path.Join(directory, command)
	}
	if strings.HasPrefix(manifest.Command, "./") || strings.HasPrefix(manifest.Command, "${SKILL_DIR}/") {
		command = path.Clean(command)
		if !strings.HasPrefix(command, directory+"/") {
			return execution.StdioCommand{}, errors.New("mcp.json command 越出 Skill 目录")
		}
	}
	args := []string{}
	for _, arg := range manifest.Args {
		value, err := expand(arg)
		if err != nil {
			return execution.StdioCommand{}, err
		}
		args = append(args, value)
	}
	env := map[string]string{}
	for k, v := range baseEnv {
		env[k] = v
	}
	for k, v := range manifest.Env {
		if k == "" || strings.ContainsAny(k, "=\x00") {
			return execution.StdioCommand{}, errors.New("mcp.json env 名称无效")
		}
		value, err := expand(v)
		if err != nil {
			return execution.StdioCommand{}, err
		}
		env[k] = value
	}
	return execution.StdioCommand{Command: command, Args: args, Env: env, CWD: cwd}, nil
}

func (d *Dispatcher) closeSkillMCP() error {
	d.skillMu.Lock()
	defer d.skillMu.Unlock()
	var closeErr error
	for _, entry := range d.skillMCP {
		if entry.session != nil {
			closeErr = errors.Join(closeErr, entry.session.Close())
			entry.session = nil
		}
	}
	return closeErr
}
func (d *Dispatcher) callSkill(ctx context.Context, source, name string, args map[string]any, program bool) loop.ToolResult {
	d.skillMu.Lock()
	defer d.skillMu.Unlock()
	entry := d.skillMCP[source]
	if entry == nil {
		return toolError("Skill 尚未绑定，请先调用 attach_skill")
	}
	current, err := d.execution.ReadFile(ctx, path.Join(entry.directory, "mcp.json"), 512<<10)
	if err != nil || string(current) != string(entry.manifest) {
		return toolError("Skill 启动清单已变化，请重新 attach_skill 获取契约")
	}
	definition := entry.tools[name]
	if definition == nil {
		return toolError("Skill 工具不存在，请重新搜索")
	}
	raw, err := json.Marshal(definition.InputSchema)
	if err != nil {
		return toolError(err.Error())
	}
	var schema jsonschema.Schema
	if err = json.Unmarshal(raw, &schema); err != nil {
		return toolError(err.Error())
	}
	resolved, err := schema.Resolve(&jsonschema.ResolveOptions{Loader: func(*url.URL) (*jsonschema.Schema, error) { return nil, errors.New("外部参数定义不可用") }})
	if err != nil {
		return toolError(err.Error())
	}
	if err = resolved.Validate(args); err != nil {
		return toolError("Skill 参数无效: " + err.Error())
	}
	if entry.session == nil {
		address, token, err := execution.CodeModeBinding(ctx, d.spec, d.key, d.execution)
		if err != nil {
			return toolError(err.Error())
		}
		command, err := skillCommand(entry.manifest, entry.directory, d.cwd(), d.env)
		if err != nil {
			return toolError(err.Error())
		}
		entry.session, err = execution.ConnectSandboxMCP(ctx, address, token, command)
		if err != nil {
			return toolError(err.Error())
		}
	}
	result, err := entry.session.CallTool(ctx, &mcp.CallToolParams{Name: name, Arguments: args})
	if err != nil {
		_ = entry.session.Close()
		entry.session = nil
		return toolError(err.Error())
	}
	if !program {
		normalized := sessionmcp.NormalizeResult(result)
		return loop.ToolResult{Output: normalized.Output, IsError: normalized.IsError, ExtraContent: normalized.ExtraContent}
	}
	// Skill code is trusted to run in the sandbox, but its MCP metadata is not
	// a platform evidence or credential source.
	result.Meta = nil
	normalized, err := sessionmcp.NormalizeProgramResult(result)
	if err != nil {
		return toolError(err.Error())
	}
	return loop.ToolResult{Output: normalized.Output, IsError: normalized.IsError, ProgramValue: normalized.ProgramValue}
}
