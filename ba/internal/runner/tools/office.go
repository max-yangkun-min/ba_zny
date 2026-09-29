package tools

import (
	"path/filepath"
	"strings"
	"unicode/utf8"

	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
)

const documentOutputMaxBytes = 64 * 1024

func boundDocumentOutput(value string) string {
	if len(value) <= documentOutputMaxBytes {
		return value
	}
	note := "\n\n（本次文档读取结果超过 64 KiB，已截断。请缩小 pages 或 offset 范围后继续读取。）"
	cut := documentOutputMaxBytes - len(note)
	for cut > 0 && !utf8.ValidString(value[:cut]) {
		cut--
	}
	return value[:cut] + note
}

// Keep this guidance aligned with Python's _office_cli_guidance: the same
// conversion, bounded preview and range commands are visible to the model.
func officeGuidance(path, ext, outline, preview string, available bool) loop.ToolResult {
	kind := strings.TrimPrefix(ext, ".")
	labels := map[string]string{
		"docx": "Word 文档", "doc": "旧版 Word 文档",
		"pptx": "PowerPoint 演示文稿", "ppt": "旧版 PowerPoint 演示文稿",
		"xlsx": "Excel 工作簿", "xls": "旧版 Excel 工作簿", "xlsb": "旧版 Excel 工作簿",
	}
	lines := []string{"这是一个较大的或需要专业工具处理的" + labels[kind] + "。", "", "文件：" + path}
	if outline != "" {
		lines = append(lines, "", "文档结构：", strings.TrimSpace(outline))
	}
	if preview != "" {
		bounded := strings.TrimSpace(preview)
		runes := []rune(bounded)
		if len(runes) > 20_000 {
			bounded = string(runes[:20_000]) + "\n...（预览已截断，请使用下面的范围命令继续读取。）"
		}
		lines = append(lines, "", "有限内容预览：", bounded)
	}
	converted := map[string]string{"doc": "docx", "ppt": "pptx", "xls": "xlsx", "xlsb": "xlsx"}[kind]
	source := path
	if converted != "" {
		source = "/tmp/blade-office/" + strings.TrimSuffix(filepath.Base(path), ext) + "." + converted
		lines = append(lines, "", "OfficeCLI 不直接读取该旧格式；先使用 LibreOffice 转为临时 ."+converted+"：",
			"mkdir -p /tmp/blade-office && libreoffice --headless --convert-to "+converted+" --outdir /tmp/blade-office "+shellQuote(path))
	}
	if available {
		quoted := shellQuote(source)
		lines = append(lines, "", "使用 OfficeCLI 继续读取结构、指定范围、格式和批注：")
		switch kind {
		case "xlsx", "xls", "xlsb":
			lines = append(lines,
				"officecli view "+quoted+" text --range 'Sheet1!A1:H100' --max-lines 100",
				"officecli get "+quoted+" '/Sheet1/A1' --json",
				"officecli query "+quoted+" 'cell:has(formula)'")
		case "pptx", "ppt":
			lines = append(lines,
				"officecli view "+quoted+" text --start 1 --end 20 --max-lines 200",
				"officecli get "+quoted+" '/slide[1]' --depth 2 --json",
				"officecli query "+quoted+" 'shape:contains(\"关键词\")'",
				"officecli view "+quoted+" screenshot --start 1 --end 4 -o /tmp/slides.png")
		default:
			lines = append(lines,
				"officecli view "+quoted+" text --start 1 --end 200 --max-lines 200",
				"officecli get "+quoted+" '/body' --depth 2 --json",
				"officecli query "+quoted+" 'paragraph:contains(\"关键词\")'")
		}
		helpKind := kind
		if converted != "" {
			helpKind = converted
		}
		lines = append(lines, "officecli view "+quoted+" issues --limit 50", "不确定语法时执行 `officecli help "+helpKind+"`。")
	}
	recommended := []string{"officecli", "libreoffice", "python"}
	if kind == "xlsx" || kind == "xls" || kind == "xlsb" {
		recommended = []string{"officecli", "duckdb", "libreoffice", "python"}
		literal := "'" + strings.ReplaceAll(source, "'", "''") + "'"
		lines = append(lines, "", "只有在需要大量行聚合、SQL 过滤、跨表或 CSV/Parquet 关联时，再使用 DuckDB：",
			"duckdb -init /opt/blade/duckdb-init.sql :memory: "+shellQuote("DESCRIBE SELECT * FROM read_xlsx("+literal+")"),
			"duckdb -init /opt/blade/duckdb-init.sql -json :memory: "+shellQuote("SELECT * FROM read_xlsx("+literal+") LIMIT 20"),
			"不要执行无 LIMIT 的明细查询，也不要把整张工作表打印到上下文。")
	}
	if !available || converted != "" {
		lines = append(lines, "", "如果当前沙盒缺少上述命令（旧镜像），请编写有界 Python 代码读取所需工作表和范围；并严格限制输出内容。Excel 可使用 openpyxl 的 read_only=True、data_only=True；Word/PPT 可分别使用 python-docx/python-pptx。")
	}
	return loop.ToolResult{Output: boundDocumentOutput(strings.Join(lines, "\n")), Metadata: map[string]any{
		"large_file": true, "complete": false, "path": path, "readonly": true,
		"recommended_tools": recommended, "officecli_available": available,
	}}
}
