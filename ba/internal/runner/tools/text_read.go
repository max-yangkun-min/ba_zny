package tools

import (
	"context"
	"errors"
	"fmt"
	"unicode/utf8"

	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
)

func (d *Dispatcher) readPlainPage(ctx context.Context, path string, args map[string]any) loop.ToolResult {
	offset, limit := 1, 2000
	if value, ok := args["offset"].(float64); ok && value > 0 {
		offset = int(value)
	}
	if value, ok := args["limit"].(float64); ok && value > 0 {
		limit = int(value)
	}
	page, err := d.execution.ReadText(ctx, d.resolvePath(path), offset-1, limit)
	if err != nil {
		if errors.Is(err, execution.ErrResultUnknown) {
			return toolError("电脑连接中断，结果未知；请先检查状态：" + err.Error())
		}
		return environmentError(err)
	}
	return formatTextPage(path, page, offset, limit)
}

func formatTextPage(path string, page execution.TextPage, offset, limit int) loop.ToolResult {
	suffix := ""
	end := page.TotalLines
	if offset-1 < page.TotalLines && limit < page.TotalLines-(offset-1) {
		end = offset - 1 + limit
	}
	if end < page.TotalLines {
		suffix = fmt.Sprintf("\n\n（文件共 %d 行，已显示第 %d-%d 行。使用 offset 和 limit 参数读取其余部分。）", page.TotalLines, offset, end)
	}
	suffix += "\n\n[checksum: " + page.Checksum + "]"
	chars := page.ContentChars + utf8.RuneCountInString(suffix)
	output := page.Content + suffix
	if chars > 20000 {
		// Include the omitted display tail, checksum and note in guidance's size.
		guidance := largeTextGuidanceSize(path, output, page.TotalLines, chars, false)
		return *guidance
	}
	return loop.ToolResult{Output: output, Metadata: map[string]any{
		"checksum": page.Checksum, "total_lines": page.TotalLines,
	}}
}
