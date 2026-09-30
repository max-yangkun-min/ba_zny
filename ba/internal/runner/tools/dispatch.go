// Package tools dispatches ordinary chat tools to their execution owner.
package tools

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
	"github.com/blade-hq/blade-agent/ba/internal/runner/observability"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type Dispatcher struct {
	spec      serverapi.RunSpec
	lookup    serverapi.Lookup
	api       *serverapi.Client
	execution execution.Environment
	env       map[string]string
	workspace string
}

func New(ctx context.Context, spec serverapi.RunSpec, _ serverapi.Credential, env map[string]string, api *serverapi.Client, key []byte, workspace string) (loop.Tool, error) {
	d := &Dispatcher{spec: spec, lookup: serverapi.Lookup{SessionID: spec.SessionID, UserID: spec.UserID}, api: api, env: env, workspace: workspace}
	var err error
	d.execution, err = execution.Open(ctx, spec, api, key)
	if err != nil {
		return nil, err
	}
	if err := d.execution.EnsureRunning(ctx); err != nil {
		_ = d.execution.Close()
		return nil, err
	}
	return d, nil
}

func (d *Dispatcher) Close() error {
	if d.execution != nil {
		return d.execution.Close()
	}
	return nil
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
	local := name
	if _, tail, ok := strings.Cut(name, ":"); ok {
		local = tail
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
		if local == "CD" && !result.Result.IsError {
			if change, ok := metadata["workspace_change"].(map[string]any); ok {
				if target, ok := change["to"].(string); ok && target != "" {
					d.spec.CWD = target
				}
			}
		}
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
	command := textArg(args, "command")
	if command == "" {
		return toolError("command 参数必填")
	}
	timeout := 120 * time.Second
	if value, ok := args["timeout"].(float64); ok && value > 0 {
		timeout = time.Duration(value) * time.Millisecond
	}
	if timeout > 30*time.Minute {
		timeout = 30 * time.Minute
	}
	return d.command(ctx, command, textArg(args, "cwd"), timeout)
}

func (d *Dispatcher) command(ctx context.Context, command, cwd string, timeout time.Duration) loop.ToolResult {
	if cwd == "" {
		cwd = d.spec.CWD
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
	output.WriteString(result.Output)
	message := output.String()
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

func (d *Dispatcher) readBytes(ctx context.Context, path string) ([]byte, error) {
	return d.execution.ReadFile(ctx, d.resolvePath(path), 20<<20)
}

func (d *Dispatcher) writeBytes(ctx context.Context, path string, content []byte) error {
	return d.execution.WriteFile(ctx, d.resolvePath(path), content)
}

func (d *Dispatcher) resolvePath(path string) string {
	if d.spec.PathNamespace == "native" && (strings.Contains(d.spec.CWD, `\`) || len(d.spec.CWD) >= 2 && d.spec.CWD[1] == ':') {
		return d.resolveWindowsPath(path)
	}
	if filepath.IsAbs(path) {
		return filepath.Clean(path)
	}
	if path == "$HOME" && d.spec.RuntimeHome != "" {
		return d.spec.RuntimeHome
	}
	if strings.HasPrefix(path, "$HOME/") && d.spec.RuntimeHome != "" {
		return filepath.Clean(filepath.Join(d.spec.RuntimeHome, strings.TrimPrefix(path, "$HOME/")))
	}
	return filepath.Clean(filepath.Join(d.spec.CWD, path))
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
			value = d.spec.CWD + `\` + value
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
	if err := d.writeBytes(ctx, path, []byte(content)); err != nil {
		return environmentError(err)
	}
	return loop.ToolResult{Output: "已写入文件: " + path}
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
		"rg --with-filename --line-number --no-heading --color never --no-ignore --glob '!.*' -F -e " + quotedPattern + " -- " + quotedPath + "; " +
		"status=$?; [ \"$status\" -eq 1 ] && exit 0; exit \"$status\"; else " +
		"grep -RHIn -F --exclude-dir='.*' -- " + quotedPattern + " " + quotedPath + "; " +
		"status=$?; [ \"$status\" -eq 1 ] && exit 0; exit \"$status\"; fi"
	result := d.command(ctx, command, "", 60*time.Second)
	if result.IsError || result.Interrupted {
		return result
	}
	matches := make([]map[string]any, 0)
	for _, line := range strings.Split(strings.TrimSuffix(result.Output, "\n"), "\n") {
		if line == "" {
			continue
		}
		parts := strings.SplitN(line, ":", 3)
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
	edits, ok := args["edits"].([]any)
	if !ok || len(edits) == 0 {
		return toolError("edits 参数必填")
	}
	data, err := d.readBytes(ctx, path)
	if err != nil {
		return environmentError(err)
	}
	content := strings.ReplaceAll(string(data), "\r\n", "\n")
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
		} else {
			content = strings.Replace(content, old, newText, 1)
		}
	}
	if err := d.writeBytes(ctx, path, []byte(content)); err != nil {
		return environmentError(err)
	}
	return loop.ToolResult{Output: "已编辑文件: " + path}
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
	data, err := d.readBytes(ctx, path)
	if err != nil {
		if errors.Is(err, execution.ErrResultUnknown) {
			return toolError("电脑连接中断，结果未知；请先检查状态：" + err.Error())
		}
		return environmentError(err)
	}
	if ext == ".pdf" {
		pages := textArg(args, "pages")
		imagePreview := d.spec.Provider.SupportsVision && d.spec.Provider.ToolResultImageMode != "disabled"
		value, err := d.api.ConvertRichFile(ctx, d.lookup, data, pages, imagePreview)
		if err != nil {
			return toolError("PDF 转换不可用：" + err.Error())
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
	if ext == ".png" || ext == ".jpg" || ext == ".jpeg" || ext == ".gif" || ext == ".webp" || ext == ".bmp" {
		return d.readImage(path, ext, data)
	}
	offset := 1
	if value, ok := args["offset"].(float64); ok && value > 0 {
		offset = int(value)
	}
	limit := 2000
	if value, ok := args["limit"].(float64); ok && value > 0 {
		limit = int(value)
	}
	return formatPlainRead(path, string(data), offset, limit)
}

func (d *Dispatcher) readOffice(ctx context.Context, callID, path, ext string) loop.ToolResult {
	if ext == ".doc" || ext == ".ppt" || ext == ".xls" || ext == ".xlsb" {
		return officeGuidance(path, ext, "", "", true)
	}
	outline := d.command(ctx, "OFFICECLI_NO_AUTO_RESIDENT=1 officecli view "+shellQuote(path)+" outline", "", 120*time.Second)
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
	preview := d.command(ctx, "OFFICECLI_NO_AUTO_RESIDENT=1 officecli view "+shellQuote(path)+" text --max-lines 200", "", 120*time.Second)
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
