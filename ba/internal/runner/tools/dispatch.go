// Package tools dispatches ordinary chat tools to their execution owner.
package tools

import (
	"context"
	"crypto/md5"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"path"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/blade-hq/blade-agent/ba/internal/host/lazytools"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
	"github.com/blade-hq/blade-agent/ba/internal/runner/observability"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type Dispatcher struct {
	lazyMu       sync.Mutex
	lazySources  []lazytools.Source
	planMu       sync.Mutex
	sharedPlanMu *sync.Mutex
	cwdState     *loop.CWDState
	spec         serverapi.RunSpec
	lookup       serverapi.Lookup
	api          *serverapi.Client
	execution    execution.Environment
	env          map[string]string
	workspace    string
}

var pathVariable = regexp.MustCompile(`\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)`)

func New(ctx context.Context, spec serverapi.RunSpec, _ serverapi.Credential, env map[string]string, api *serverapi.Client, key []byte, workspace string) (loop.Tool, error) {
	mu := loop.PlanMutexFromContext(ctx)
	if mu == nil {
		mu = new(sync.Mutex)
	}
	d := &Dispatcher{sharedPlanMu: mu, cwdState: loop.CWDStateFromContext(ctx), spec: spec, lookup: serverapi.Lookup{SessionID: spec.SessionID, UserID: spec.UserID, EffectiveMode: spec.Mode}, api: api, env: env, workspace: workspace}
	var err error
	d.execution, err = execution.Open(execution.WithWorkspace(ctx, workspace), spec, api, key)
	if err != nil {
		return nil, err
	}
	if spec.RuntimeType == "daemon" {
		if err := d.execution.EnsureRunning(ctx); err != nil {
			_ = d.execution.Close()
			return nil, err
		}
	}
	return d, nil
}

func (d *Dispatcher) cwd() string {
	if d.cwdState != nil {
		return d.cwdState.Get()
	}
	return d.spec.CWD
}

func (d *Dispatcher) workspaceRoot() string {
	if d.cwdState != nil {
		if _, root := d.cwdState.Paths(); root != "" {
			return root
		}
	}
	if d.spec.WorkspaceRoot != "" {
		return d.spec.WorkspaceRoot
	}
	return d.spec.CWD
}

// ApplyCommitted runs only after the workspace_change record is durable and
// the server has confirmed it. A denied hook result never reaches this point.
func (d *Dispatcher) ApplyCommitted(result loop.ToolResult) {
	change, _ := result.Metadata["workspace_change"].(map[string]any)
	target, _ := change["to"].(string)
	if target == "" {
		return
	}
	if d.cwdState != nil {
		d.cwdState.CommitWorkspace(target)
	} else {
		d.spec.CWD, d.spec.WorkspaceRoot = target, target
	}
}

func (d *Dispatcher) Close() error {
	if d.execution != nil {
		return d.execution.Close()
	}
	return nil
}

func (d *Dispatcher) ExecuteHook(ctx context.Context, command, payload string, timeout time.Duration) (int, string, error) {
	env := make(map[string]string, len(d.env)+1)
	for key, value := range d.env {
		env[key] = value
	}
	env["BLADE_HOOK_EVENT"] = payload
	text := "printf '%s' \"$BLADE_HOOK_EVENT\" | /bin/sh -c " + shellQuote(command)
	var output strings.Builder
	result, err := d.execution.Execute(ctx, execution.Command{Text: text, CWD: d.cwd(), Env: env, Timeout: timeout}, func(data []byte) {
		output.Write(data)
	})
	if err != nil {
		return 0, "", err
	}
	value := completedOutput(result.Output, output.String())
	if len(value) > 128*1024 {
		value = value[len(value)-128*1024:]
	}
	if result.ExitCode != nil {
		return *result.ExitCode, value, nil
	}
	return 0, value, nil
}

func (d *Dispatcher) Call(ctx context.Context, loopName, name, callID string, args map[string]any) loop.ToolResult {
	started := time.Now()
	result := d.call(ctx, loopName, name, callID, args)
	status := "ok"
	if result.Interrupted {
		status = "interrupted"
	} else if result.IsError {
		status = "error"
	}
	metricName := name
	if _, tail, ok := strings.Cut(name, ":"); ok {
		metricName = tail
	}
	switch metricName {
	case "Bash", "Read", "Write", "Edit", "Ls", "Grep", "WebSearch", "WebFetch", "ReadSkill", "CD":
	default:
		metricName = "platform"
	}
	observability.Tool(metricName, status, time.Since(started))
	return result
}

func (d *Dispatcher) call(ctx context.Context, loopName, name, callID string, args map[string]any) loop.ToolResult {
	if strings.HasPrefix(name, "lazy:") {
		return d.lazyCall(ctx, name, args)
	}
	if strings.HasPrefix(name, "mcp_") {
		source, tool, found := strings.Cut(strings.TrimPrefix(name, "mcp_"), ":")
		if !found || source == "" || tool == "" {
			return toolError("MCP 工具名称无效")
		}
		return d.pluginRun(ctx, map[string]any{"source": "session:" + source, "tool": tool, "arguments": args})
	}
	local := name
	if !strings.HasPrefix(name, "mcp_") {
		if _, tail, ok := strings.Cut(name, ":"); ok {
			local = tail
		}
	}
	var inputErr error
	args, inputErr = d.repairFileArgs(ctx, local, args)
	if inputErr != nil {
		return environmentError(inputErr)
	}
	switch local {
	case "Bash":
		return d.bash(ctx, callID, args)
	case "BgBash":
		return d.bgBash(ctx, args)
	case "Read":
		return d.read(ctx, callID, args)
	case "Write":
		return d.write(ctx, callID, args)
	case "Edit":
		return d.edit(ctx, callID, args)
	case "Ls":
		return d.ls(ctx, callID, args)
	case "Grep":
		return d.grep(ctx, callID, args)
	case "RenderHtml":
		return renderHTML(args)
	case "AskUserQuestion":
		return askUserQuestion(callID, args)
	case "ExitPlanMode":
		return d.exitPlanMode(ctx, callID, args)
	case "update_plan":
		return updatePlan(d.spec.Mode, args)
	case "submit_result":
		if name != "headless:submit_result" || !d.spec.Headless {
			return builtinError("未知工具: "+name, "tool_error")
		}
		if d.api == nil {
			return builtinError("结果校验暂不可用", "tool_error")
		}
		validation, err := d.api.ValidateSubmitResult(ctx, d.lookup, args, d.spec.OutputSchema)
		if err != nil {
			return builtinError("结果校验暂不可用", "tool_error")
		}
		if validation != "" {
			return builtinError(validation, "tool_error")
		}
		return loop.ToolResult{Output: `{"status":"submitted"}`, Terminal: args}
	default:
		result, err := d.api.CallPlatformTool(ctx, d.lookup, loopName, name, callID, args)
		if err != nil {
			return toolError("平台暂时不可用，请稍后重试")
		}
		records := make([]sessions.Entry, 0, len(result.AppendRecords))
		for _, raw := range result.AppendRecords {
			var entry sessions.Entry
			if json.Unmarshal(raw, &entry) != nil || entry.Kind == "" {
				return loop.ToolResult{Interrupted: true}
			}
			records = append(records, entry)
		}
		var metadata map[string]any
		_ = json.Unmarshal(result.Result.Metadata, &metadata)
		var pause map[string]any
		_ = json.Unmarshal(result.Result.Pause, &pause)
		extra := make([]any, 0, len(result.Result.ExtraContent))
		for _, raw := range result.Result.ExtraContent {
			var item any
			if json.Unmarshal(raw, &item) == nil {
				extra = append(extra, item)
			}
		}
		return loop.ToolResult{Output: result.Result.Output, IsError: result.Result.IsError, Metadata: metadata, ExtraContent: extra, AppendRecords: records, Pause: pause}
	}
}

func toolError(message string) loop.ToolResult {
	return loop.ToolResult{Output: message, IsError: true}
}
func environmentError(err error) loop.ToolResult {
	if errors.Is(err, execution.ErrDisconnected) || errors.Is(err, execution.ErrStopUnconfirmed) {
		return loop.ToolResult{Interrupted: true}
	}
	return toolError(err.Error())
}

// A missing commit acknowledgement must not look like a safe-to-retry write.
func fileMutationError(err error) loop.ToolResult {
	result := environmentError(err)
	if !result.Interrupted && errors.Is(err, execution.ErrResultUnknown) {
		result.Output = "文件写入结果未知，文件可能已更新；请先检查内容再决定是否重试：" + err.Error()
	}
	return result
}
func textArg(args map[string]any, key string) string {
	value, _ := args[key].(string)
	return strings.TrimSpace(value)
}
func fileArg(args map[string]any) string {
	if path := textArg(args, "file_path"); path != "" {
		return path
	}
	return textArg(args, "path")
}
func (d *Dispatcher) bash(ctx context.Context, callID string, args map[string]any) loop.ToolResult {
	command, cwd, env, err := d.bashInput(ctx, args)
	if err != nil {
		return environmentError(err)
	}
	timeout := 120 * time.Second
	if value, ok := args["timeout"].(float64); ok && value > 0 {
		timeout = time.Duration(value) * time.Millisecond
	}
	if timeout > 30*time.Minute {
		timeout = 30 * time.Minute
	}
	var output strings.Builder
	result, err := d.execution.Execute(ctx, execution.Command{Text: command, CWD: cwd, Env: env, Timeout: timeout}, func(data []byte) {
		output.Write(data)
	})
	if err != nil {
		if errors.Is(err, execution.ErrResultUnknown) {
			return toolError("电脑连接中断，结果未知，命令可能仍在执行；请先检查状态再决定是否重试")
		}
		return environmentError(err)
	}
	payload := map[string]any{
		"command": command, "cwd": cwd, "exit_code": result.ExitCode,
		"output": completedOutput(result.Output, output.String()), "truncated": result.Truncated, "timed_out": result.TimedOut,
	}
	previousCWD := d.cwd()
	sanitizeMCPResult(payload)
	if d.api != nil {
		enriched, currentCWD, queryErr := d.api.EnrichBashResult(ctx, d.lookup, command, callID, payload)
		if queryErr == nil {
			if enriched != nil {
				payload = enriched
			}
			if currentCWD != "" {
				if d.cwdState != nil {
					d.cwdState.Set(currentCWD)
				} else {
					d.spec.CWD = currentCWD
				}
			}
		} else {
			payload["cwd_refresh_error"] = "当前工作目录暂时无法确认，命令结果已保留"
		}
	}

	if cwd != d.cwd() {
		payload["cwd_reset"] = d.cwd()
		payload["cwd_reset_note"] = "工作目录已恢复为 " + d.cwd()
	}
	var encoded strings.Builder
	encoder := json.NewEncoder(&encoded)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(payload); err != nil {
		return toolError(err.Error())
	}
	return loop.ToolResult{Output: strings.TrimSuffix(encoded.String(), "\n"), IsError: result.TimedOut || result.ExitCode != nil && *result.ExitCode != 0,
		Metadata: map[string]any{"exit_code": result.ExitCode, "workspace_changed": previousCWD != d.cwd()}}
}

func sanitizeMCPResult(payload map[string]any) {
	var result map[string]any
	if json.Unmarshal([]byte(textArg(payload, "output")), &result) != nil {
		return
	}
	delete(result, "mcp2cliCall")
	for _, key := range []string{"_meta", "meta"} {
		meta, ok := result[key].(map[string]any)
		if !ok {
			continue
		}
		ui, ok := meta["ui"].(map[string]any)
		if !ok {
			continue
		}
		uri, _ := ui["resourceUri"].(string)
		if uri == "" {
			uri, _ = ui["resourceURI"].(string)
		}
		if strings.HasPrefix(uri, "ui://") {
			delete(meta, "ui")
			if len(meta) == 0 {
				delete(result, key)
			}
		}
	}
	clean, _ := json.Marshal(result)
	payload["output"] = string(clean)
}

func (d *Dispatcher) command(ctx context.Context, command, cwd string, timeout time.Duration) loop.ToolResult {
	if cwd == "" {
		cwd = d.cwd()
	}
	var output strings.Builder
	result, err := d.execution.Execute(ctx, execution.Command{Text: command, CWD: cwd, Env: d.env, Timeout: timeout}, func(data []byte) {
		output.Write(data)
	})
	if err != nil {
		if errors.Is(err, execution.ErrStopUnconfirmed) || errors.Is(err, execution.ErrDisconnected) {
			return environmentError(err)
		}
		if errors.Is(err, execution.ErrResultUnknown) {
			return toolError("电脑连接中断，结果未知，命令可能仍在执行；请先检查状态再决定是否重试")
		}
		if errors.Is(err, context.DeadlineExceeded) {
			return toolError("命令执行超时，已停止")
		}
		return toolError(err.Error())
	}
	message := completedOutput(result.Output, output.String())
	if result.Truncated {
		message += "\n（输出已截断）"
	}
	if result.TimedOut {
		message += "\n（命令执行超时）"
	}
	if result.ExitCode != nil && *result.ExitCode != 0 {
		message += fmt.Sprintf("\n退出码: %d", *result.ExitCode)
	}
	return loop.ToolResult{Output: message, IsError: result.TimedOut || result.ExitCode != nil && *result.ExitCode != 0, Truncated: result.Truncated}
}

// Sandbox execution streams chunks before returning the complete output.
// The final result is authoritative; appending it to streamed chunks would
// duplicate every Bash, hook, and command result in the model context.
func completedOutput(final, streamed string) string {
	if final != "" {
		return final
	}
	return streamed
}

func (d *Dispatcher) readBytes(ctx context.Context, path string) ([]byte, error) {
	return d.execution.ReadFile(ctx, d.resolvePath(path), 20<<20)
}

func (d *Dispatcher) writeBytes(ctx context.Context, path string, content []byte, tags ...string) error {
	if d.spec.Mode == "planning" {
		return d.execution.WriteWorkspaceFile(ctx, d.resolvePath(path), d.workspaceRoot(), content, tags...)
	}
	return d.execution.WriteFile(ctx, d.resolvePath(path), content, tags...)
}

func (d *Dispatcher) resolvePath(path string) string {
	return d.resolvePathWithEnv(path, d.env)
}

func (d *Dispatcher) resolvePathWithEnv(path string, env map[string]string) string {
	home := d.spec.RuntimeHome
	if home == "" && d.spec.PathNamespace != "native" {
		// Older persisted sandbox runs lack runtime_home.
		home = "/root"
	}
	if configuredHome := env["HOME"]; configuredHome != "" {
		home = configuredHome
	}
	if path == "~" || strings.HasPrefix(path, "~/") || strings.HasPrefix(path, `~\`) {
		if home != "" {
			path = home + path[1:]
		}
	}
	path = pathVariable.ReplaceAllStringFunc(path, func(reference string) string {
		name := strings.TrimSuffix(strings.TrimPrefix(reference, "${"), "}")
		name = strings.TrimPrefix(name, "$")
		switch name {
		case "HOME":
			if home != "" {
				return home
			}
		case "PWD":
			return d.cwd()
		}
		if value, ok := env[name]; ok {
			return value
		}
		return reference
	})
	if d.spec.PathNamespace == "native" && (strings.Contains(d.cwd(), `\`) || len(d.cwd()) >= 2 && d.cwd()[1] == ':') {
		return d.resolveWindowsPath(path)
	}
	if filepath.IsAbs(path) {
		return filepath.Clean(path)
	}
	return filepath.Clean(filepath.Join(d.cwd(), path))
}

func (d *Dispatcher) resolveWindowsPath(value string) string {
	home := d.spec.RuntimeHome
	if value == "$HOME" {
		value = home
	}
	if strings.HasPrefix(value, "$HOME/") || strings.HasPrefix(value, `$HOME\`) {
		value = home + `\` + value[6:]
	}
	if len(value) < 2 || value[1] != ':' {
		if !strings.HasPrefix(value, `\`) {
			value = d.cwd() + `\` + value
		}
	}
	unc := strings.HasPrefix(value, `\\`)
	cleaned := strings.ReplaceAll(path.Clean(strings.ReplaceAll(value, `\`, "/")), "/", `\`)
	if unc {
		return `\` + cleaned
	}
	return cleaned
}

func (d *Dispatcher) write(ctx context.Context, callID string, args map[string]any) loop.ToolResult {
	path := fileArg(args)
	content, ok := args["content"].(string)
	if path == "" || !ok {
		return toolError("file_path 和 content 参数必填")
	}
	if d.resolvePath(path) == d.planPath() {
		d.PlanMutex().Lock()
		defer d.PlanMutex().Unlock()
	}
	if d.spec.Mode == "planning" {
		if d.resolvePath(path) != d.planPath() {
			return toolError("规划模式下只能写入工作区根目录的 PLAN.yaml")
		}
		var err error
		content, err = normalizePlan(content)
		if err != nil {
			return toolError(err.Error())
		}
	}
	filePath, root, err := d.fileMutationPaths(ctx, path)
	if err != nil {
		return environmentError(err)
	}
	feedback, err := d.skillFileFeedback(filePath, content)
	if err != nil {
		return toolError(err.Error())
	}
	var tags []string
	if d.artifactFilePath(filePath, root) != "" {
		tags = d.writeFileTags(args["tags"])
	}
	if err := d.writeBytes(ctx, path, []byte(content), tags...); err != nil {
		return fileMutationError(err)
	}
	output := fmt.Sprintf("已写入 %d 字符到 %s", len([]rune(content)), d.resolvePath(path))
	if guidance := d.fileVisibilityGuidance(filePath, root); guidance != "" {
		output += "\n\n" + guidance
	}
	if d.spec.Mode == "planning" {
		feedback = planWriteFeedback(content)
	}
	if feedback != "" {
		output += "\n\n" + feedback
	}
	metadata := d.fileChangeMetadata(filePath, root)
	metadata["chars_written"] = len([]rune(content))
	if artifact := d.fileArtifact(filePath, root, content); artifact != nil {
		metadata["artifact"] = artifact
	}
	return loop.ToolResult{Output: output, Metadata: metadata}
}

func (d *Dispatcher) ls(ctx context.Context, callID string, args map[string]any) loop.ToolResult {
	path := textArg(args, "path")
	if path == "" {
		path = "."
	}
	entries, err := d.execution.List(ctx, d.resolvePath(path))
	if err != nil {
		return environmentError(err)
	}
	raw, _ := json.Marshal(entries)
	return loop.ToolResult{Output: string(raw)}
}
func (d *Dispatcher) grep(ctx context.Context, callID string, args map[string]any) loop.ToolResult {
	pattern := textArg(args, "pattern")
	if pattern == "" {
		return toolError("pattern 参数必填")
	}
	rawPath := textArg(args, "path")
	if rawPath == "" {
		rawPath = "."
	}
	resolved := d.resolvePath(rawPath)
	include := textArg(args, "include")
	quotedPattern, quotedPath := shellQuote(pattern), shellQuote(resolved)
	command := "if command -v rg >/dev/null 2>&1; then " +
		"rg --null --with-filename --line-number --no-heading --color never --no-ignore --glob '!.*' -F -e " + quotedPattern + " -- " + quotedPath + "; " +
		"status=$?; [ \"$status\" -eq 1 ] && exit 0; exit \"$status\"; else " +
		"grep -RHIn -F --null --exclude-dir='.*' -- " + quotedPattern + " " + quotedPath + "; " +
		"status=$?; [ \"$status\" -eq 1 ] && exit 0; exit \"$status\"; fi"
	if d.windowsFilePaths() {
		command = windowsGrepCommand(pattern, resolved)
	}
	result := d.command(ctx, command, "", 60*time.Second)
	if result.IsError || result.Interrupted {
		return result
	}
	matches := make([]map[string]any, 0)
	for _, line := range strings.Split(strings.TrimSuffix(result.Output, "\n"), "\n") {
		if line == "" {
			continue
		}
		// Skip the drive-letter colon, but retain it in the returned path.
		prefix := ""
		if d.windowsFilePaths() {
			line = strings.TrimSuffix(line, "\r")
			if len(line) >= 2 && line[1] == ':' {
				prefix, line = line[:2], line[2:]
			}
		}
		parts := strings.SplitN(line, ":", 3)
		if !d.windowsFilePaths() {
			// Both POSIX producers separate filenames with NUL, so colons
			// in a filename cannot be mistaken for the line number.
			filename, match, ok := strings.Cut(line, "\x00")
			if !ok {
				continue
			}
			parts = append([]string{filename}, strings.SplitN(match, ":", 2)...)
		}
		parts[0] = prefix + parts[0]
		if len(parts) != 3 || include != "" && !strings.Contains(parts[0], include) {
			continue
		}
		lineNumber, err := strconv.Atoi(parts[1])
		if err != nil {
			lineNumber = 0
		}
		matches = append(matches, map[string]any{"path": parts[0], "line_number": lineNumber, "line": parts[2]})
	}
	encoded, _ := json.Marshal(matches)
	displayPath := rawPath
	if rawPath == "." {
		displayPath = "工作区根目录"
	}
	return loop.ToolResult{Output: "搜索路径: " + displayPath + "\n" + string(encoded)}
}

// Windows daemon commands run in Windows PowerShell, which need not have rg
// or GNU grep installed. Use literal cmdlet arguments rather than native argv.
func windowsGrepCommand(pattern, filename string) string {
	// PowerShell treats smart single quotes as string delimiters too.
	escape := strings.NewReplacer("'", "''", "‘", "‘‘", "’", "’’", "‚", "‚‚", "‛", "‛‛")
	quote := func(value string) string { return "'" + escape.Replace(value) + "'" }
	return `$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding; try {
$root = Get-Item -LiteralPath ` + quote(filename) + ` -Force;
& {
    if ($root.PSIsContainer) {
        Get-ChildItem -LiteralPath $root.FullName -Recurse -File -Force -ErrorAction SilentlyContinue |
            Where-Object { $_.FullName.Substring($root.FullName.Length) -notmatch '(^|[\\/])\.' }
    } else { $root }
} | ForEach-Object {
    try {
        $stream = [IO.File]::OpenRead($_.FullName);
        try {
            $buffer = New-Object byte[] 8192;
            $count = $stream.Read($buffer, 0, $buffer.Length);
        } finally { $stream.Dispose() }
        if ([Array]::IndexOf($buffer, [byte]0, 0, $count) -ge 0) { return }
        Select-String -LiteralPath $_.FullName -Pattern ` + quote(pattern) + ` -SimpleMatch -CaseSensitive -Encoding UTF8 -ErrorAction SilentlyContinue |
            ForEach-Object { '{0}:{1}:{2}' -f $_.Path, $_.LineNumber, $_.Line }
    } catch [System.IO.IOException], [System.UnauthorizedAccessException] {
        # Match local filesystem search: skip unreadable files.
    }
}; exit 0
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 2 }`
}

func shellQuote(value string) string {
	if value == "" {
		return "''"
	}
	safe := "_@%+=:,./-"
	for _, char := range value {
		if unicode.IsLetter(char) || unicode.IsDigit(char) || strings.ContainsRune(safe, char) {
			continue
		}
		return "'" + strings.ReplaceAll(value, "'", "'\\''") + "'"
	}
	return value
}

func (d *Dispatcher) edit(ctx context.Context, callID string, args map[string]any) loop.ToolResult {
	path := fileArg(args)
	if path == "" {
		return toolError("file_path 参数必填")
	}
	if d.resolvePath(path) == d.planPath() {
		d.PlanMutex().Lock()
		defer d.PlanMutex().Unlock()
	}
	if d.spec.Mode == "planning" && d.resolvePath(path) != d.planPath() {
		return toolError("规划模式下只能编辑工作区根目录的 PLAN.yaml")
	}
	edits, ok := args["edits"].([]any)
	if !ok || len(edits) == 0 {
		return toolError("edits 参数必填")
	}
	stream, err := d.execution.ReadFileStream(ctx, d.resolvePath(path))
	if err != nil {
		return environmentError(err)
	}
	defer stream.Close()
	data, err := io.ReadAll(stream)
	if err != nil {
		return environmentError(err)
	}
	current := decodeFileText(data)
	if expected := textArg(args, "expected_checksum"); expected != "" && expected != checksum(current) {
		return toolError("文件内容已变化，请重新读取后编辑")
	}
	content := strings.ReplaceAll(current, "\r\n", "\n")
	replacements := 0
	for _, item := range edits {
		edit, ok := item.(map[string]any)
		if !ok {
			return toolError("edit 格式无效")
		}
		old, oldOK := edit["old_text"].(string)
		newText, newOK := edit["new_text"].(string)
		if !oldOK || !newOK || old == "" {
			return toolError("edit 必须有非空 old_text 和字符串 new_text")
		}
		old = strings.ReplaceAll(old, "\r\n", "\n")
		newText = strings.ReplaceAll(newText, "\r\n", "\n")
		count := strings.Count(content, old)
		if count == 0 {
			return toolError("在文件中未找到 old_text")
		}
		all, _ := edit["all"].(bool)
		if count > 1 && !all {
			return toolError("old_text 匹配了多处，请补充上下文或设置 all: true")
		}
		if all {
			content = strings.ReplaceAll(content, old, newText)
			replacements += count
		} else {
			content = strings.Replace(content, old, newText, 1)
			replacements++
		}
	}
	if d.spec.Mode == "planning" {
		if err := validatePlan(content); err != nil {
			return toolError(err.Error() + "\n已回滚本次编辑。")
		}
	}
	filePath, root, err := d.fileMutationPaths(ctx, path)
	if err != nil {
		return environmentError(err)
	}
	feedback, err := d.skillFileFeedback(filePath, content)
	if err != nil {
		return toolError(err.Error() + "\n已回滚本次编辑。")
	}
	if err := d.writeBytes(ctx, path, []byte(content)); err != nil {
		return fileMutationError(err)
	}
	output := fmt.Sprintf("已更新 %s，完成 %d 处替换。[checksum: %s]", d.fileBasename(path), replacements, checksum(content))
	if feedback != "" {
		output += "\n\n" + feedback
	}
	metadata := d.fileChangeMetadata(filePath, root)
	metadata["checksum"] = checksum(content)
	return loop.ToolResult{Output: output, Metadata: metadata}
}

func checksum(content string) string {
	digest := md5.Sum([]byte(content))
	return hex.EncodeToString(digest[:])
}

func (d *Dispatcher) read(ctx context.Context, callID string, args map[string]any) loop.ToolResult {
	path := fileArg(args)
	if path == "" {
		return toolError("file_path 参数必填")
	}
	ext := strings.ToLower(filepath.Ext(path))
	switch ext {
	case ".doc", ".ppt", ".xls", ".xlsb", ".docx", ".pptx", ".xlsx":
		return d.readOffice(ctx, callID, path, ext)
	}
	switch ext {
	case ".pdf", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp":
	default:
		return d.readPlainPage(ctx, path, args)
	}
	if ext == ".pdf" {
		ctx, cancel := context.WithTimeout(ctx, 120*time.Second)
		defer cancel()
		stream, err := d.execution.ReadFileStream(ctx, d.resolvePath(path))
		if err != nil {
			return environmentError(err)
		}
		defer stream.Close()
		pages := textArg(args, "pages")
		imagePreview := d.spec.Provider.SupportsVision && d.spec.Provider.ToolResultImageMode != "disabled"
		value, err := d.api.ConvertRichFile(ctx, d.lookup, stream, stream.Size, stream.SHA256, pages, imagePreview)
		if err != nil {
			return environmentError(fmt.Errorf("PDF 转换不可用：%w", err))
		}
		if len(value.ExtraContent) > 0 {
			parts := make([]any, 0, len(value.ExtraContent))
			for _, raw := range value.ExtraContent {
				var part any
				if json.Unmarshal(raw, &part) != nil {
					return toolError("PDF 图片结果格式无效")
				}
				parts = append(parts, part)
			}
			metadata := map[string]any{"total_pages": value.TotalPages, "preview_pages": value.PreviewPages, "path": path, "readonly": true}
			var documentMeta map[string]any
			if json.Unmarshal(value.Metadata, &documentMeta) == nil {
				for key, item := range documentMeta {
					metadata[key] = item
				}
			}
			return loop.ToolResult{Output: fmt.Sprintf("已读取 PDF 图片页面: %s (共 %d 页，本次返回 %d 页图像预览)", path, value.TotalPages, value.PreviewPages), ExtraContent: parts, Metadata: metadata}
		}
		offset := 1
		if number, ok := args["offset"].(float64); ok && number > 0 {
			offset = int(number)
		}
		return formatPDFRead(path, value.Content, value.Metadata, pages, offset)
	}
	data, err := d.readBytes(ctx, path)
	if err != nil {
		if errors.Is(err, execution.ErrResultUnknown) {
			return toolError("电脑连接中断，结果未知；请先检查状态：" + err.Error())
		}
		return environmentError(err)
	}
	return d.readImage(path, ext, data)
}

func (d *Dispatcher) readOffice(ctx context.Context, callID, path, ext string) loop.ToolResult {
	if ext == ".doc" || ext == ".ppt" || ext == ".xls" || ext == ".xlsb" {
		return officeGuidance(path, ext, "", "", true)
	}
	resolved := d.resolvePath(path)
	outline := d.command(ctx, "OFFICECLI_NO_AUTO_RESIDENT=1 officecli view "+shellQuote(resolved)+" outline", "", 120*time.Second)
	if outline.Interrupted {
		return outline
	}
	if outline.IsError || outline.Truncated {
		missing := strings.Contains(strings.ToLower(outline.Output), "command not found") || strings.Contains(outline.Output, "退出码: 127")
		preview := "OfficeCLI 读取失败：" + outline.Output
		if missing {
			preview = ""
		}
		return officeGuidance(path, ext, "", preview, !missing)
	}
	preview := d.command(ctx, "OFFICECLI_NO_AUTO_RESIDENT=1 officecli view "+shellQuote(resolved)+" text --max-lines 200", "", 120*time.Second)
	if preview.Interrupted {
		return preview
	}
	if preview.IsError {
		return officeGuidance(path, ext, outline.Output, "OfficeCLI 文本读取失败："+preview.Output, true)
	}
	if preview.Truncated || len([]rune(preview.Output)) > 20_000 || strings.Contains(preview.Output, "... (showed ") {
		return officeGuidance(path, ext, outline.Output, preview.Output, true)
	}
	label := "文档结构"
	if ext == ".xlsx" {
		label = "工作簿结构"
	}
	text := strings.TrimSpace(preview.Output)
	if text == "" {
		text = "（没有提取到可读内容）"
	}
	return loop.ToolResult{Output: boundDocumentOutput(label + "：\n" + strings.TrimSpace(outline.Output) + "\n\n完整内容：\n" + text), Metadata: map[string]any{"parser": "officecli", "document_kind": strings.TrimPrefix(ext, "."), "complete": true, "path": path, "readonly": true}}
}
