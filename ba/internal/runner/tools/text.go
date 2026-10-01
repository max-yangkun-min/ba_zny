package tools

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
	textunicode "golang.org/x/text/encoding/unicode"
)

// Match Python's read_file UTF-8 errors="replace" before hashing or editing.
func decodeFileText(data []byte) string {
	content, _ := textunicode.UTF8.NewDecoder().String(string(data))
	return content
}

// Python's sandbox Read returns a checksum of the whole file even when the
// requested page is small. Keep that marker and the line numbering in sync.
func formatPlainRead(path, content string, offset, limit int) loop.ToolResult {
	content = decodeFileText([]byte(content))
	lines := strings.Split(content, "\n")
	if content == "" {
		lines = nil
	} else if strings.HasSuffix(content, "\n") {
		lines = lines[:len(lines)-1]
	}
	if offset < 1 {
		offset = 1
	}
	if limit < 1 {
		limit = 1
	}
	start := offset - 1
	end := min(len(lines), start+limit)
	formatted := make([]string, 0, max(end-start, 0))
	for i := start; i < end; i++ {
		line := strings.TrimSuffix(lines[i], "\r")
		runes := []rune(line)
		if len(runes) > 2000 {
			line = string(runes[:2000]) + "... (truncated)"
		}
		formatted = append(formatted, fmt.Sprintf("%6d\t%s", i+1, line))
	}
	output := strings.Join(formatted, "\n")
	if end < len(lines) {
		output += fmt.Sprintf("\n\n（文件共 %d 行，已显示第 %d-%d 行。使用 offset 和 limit 参数读取其余部分。）", len(lines), offset, end)
	}
	if guidance := largeTextGuidance(path, output, len(lines), false); guidance != nil {
		return *guidance
	}
	sum := checksum(content)
	return loop.ToolResult{Output: output + "\n\n[checksum: " + sum + "]", Metadata: map[string]any{
		"checksum": sum, "total_lines": len(lines),
	}}
}

func largeTextGuidance(path, sampled string, totalLines int, force bool) *loop.ToolResult {
	chars := []rune(sampled)
	if !force && len(chars) <= 20_000 {
		return nil
	}
	sample := strings.TrimRight(string(chars[:min(len(chars), 1200)]), " \t\r\n")
	if len(chars) > len([]rune(sample)) {
		sample += "\n...（样例已截断）"
	}
	commands := []string{"rg -n -C 2 -- '<关键词>' " + shellQuote(path)}
	recommended := []string{"rg"}
	switch strings.ToLower(filepath.Ext(path)) {
	case ".json":
		commands = append(commands, "jq '<表达式>' "+shellQuote(path))
		recommended = append(recommended, "jq")
	case ".csv", ".tsv":
		source := "read_csv_auto('" + strings.ReplaceAll(path, "'", "''") + "')"
		commands = append(commands, "duckdb -json :memory: "+shellQuote("SELECT * FROM "+source+" LIMIT 20"))
		recommended = append(recommended, "duckdb")
	case ".jsonl", ".ndjson":
		source := "read_json_auto('" + strings.ReplaceAll(path, "'", "''") + "')"
		commands = append(commands, "duckdb -json :memory: "+shellQuote("SELECT * FROM "+source+" LIMIT 20"))
		recommended = append(recommended, "duckdb")
	case ".yaml", ".yml", ".toml":
		commands = append(commands, "需要结构化投影时，编写只输出所需字段的有界 Python 脚本。")
		recommended = append(recommended, "python")
	}
	output := fmt.Sprintf("这是一个较大的文本或结构化文件，未把当前读取内容直接放入上下文。\n\n文件: %s\n行数: %d\n估算字符数: 至少 %d\n触发阈值: 20000 字符\n\n有限样例：\n%s\n\n请使用沙盒中的通用 CLI 精确查询：\n%s\n\n不要通过 offset/limit 反复分页读取完整文件；只查询完成当前任务所需的信息。", path, totalLines, len(chars), sample, strings.Join(commands, "\n"))
	return &loop.ToolResult{Output: output, Metadata: map[string]any{
		"large_file": true, "total_lines": totalLines,
		"estimated_chars": len(chars), "recommended_tools": recommended,
	}}
}

func formatPDFRead(path, content string, rawMeta json.RawMessage, pages string, offset int) loop.ToolResult {
	metadata := map[string]any{}
	_ = json.Unmarshal(rawMeta, &metadata)
	lines := strings.Split(content, "\n")
	if content == "" {
		lines = nil
	} else if strings.HasSuffix(content, "\n") {
		lines = lines[:len(lines)-1]
	}
	if offset < 1 {
		offset = 1
	}
	start := offset - 1
	end := min(len(lines), start+2000)
	formatted := make([]string, 0, max(end-start, 0))
	for i := start; i < end; i++ {
		line := lines[i]
		runes := []rune(line)
		if len(runes) > 2000 {
			line = string(runes[:2000]) + "... (truncated)"
		}
		formatted = append(formatted, fmt.Sprintf("%6d\t%s", i+1, line))
	}
	output := strings.Join(formatted, "\n")
	if output == "" {
		output = "（未提取到文本内容）"
	}
	if end < len(lines) {
		output += fmt.Sprintf("\n\n（文件共 %d 行，本次返回第 %d-%d 行。PDF 请使用 pages 参数指定页码，或使用 offset 读取后续文本。）", len(lines), offset, end)
	}
	defaultRead := pages == "" && start == 0
	trimmed := strings.TrimSpace(content)
	scanned := trimmed == "" || trimmed == "(No text extracted from PDF)"
	if scanned && pages != "" {
		output = "所选 PDF 页面未提取到有效文字: " + path + "\n当前模型不支持图片输入或图片返回已禁用，未发送页面图片。文件仍保存在工作区，可切换支持图片的模型后按单页重新读取。"
	}
	if guidance := largeTextGuidance(path, content, len(lines), (scanned && defaultRead) || metadata["truncated"] == true); guidance != nil && defaultRead {
		guidance.Output += "\n\nPDF 可先用 `pdfinfo` 查看页数，用 `pdftotext` 提取文本，再通过 `rg` 搜索；需要视觉检查时用 Read 的 pages 参数读取具体页面。"
		if scanned {
			guidance.Output += "\n\n该 PDF 未提取到有效文字。请使用 Read 的 pages 参数按需读取具体页面图片。"
		}
		guidance.Metadata["path"] = path
		guidance.Metadata["readonly"] = true
		for key, value := range metadata {
			guidance.Metadata[key] = value
		}
		return *guidance
	}
	metadata["total_lines"] = len(lines)
	metadata["offset"] = offset
	metadata["path"] = path
	metadata["readonly"] = true
	return loop.ToolResult{Output: boundDocumentOutput(output), Metadata: metadata}
}
