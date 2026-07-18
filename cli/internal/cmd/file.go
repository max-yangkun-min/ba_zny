package cmd

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/so2liu/blade-agent/cli/internal/artifact"
	"github.com/so2liu/blade-agent/cli/internal/format"
	"github.com/spf13/cobra"
)

//go:embed assets/document_preview.py
var documentPreviewScript string

func newFileCmd() *cobra.Command {
	c := &cobra.Command{
		Use:   "file",
		Short: "大文件：查看结构并按需查询内容",
		Long:  "直接查询当前沙盒工作区内的文件，不经过后端 API，也不会把完整大文件放入智能体上下文。",
	}
	c.AddCommand(newFileInspectCmd())
	c.AddCommand(newFileQueryCmd())
	c.AddCommand(newFilePreviewCmd())
	return c
}

func newFilePreviewCmd() *cobra.Command {
	var output, kind, pages string
	var dpi, maxPages int
	c := &cobra.Command{
		Use:   "preview <file-path>",
		Short: "把 PDF、Office 或 HTML 渲染成页面图片",
		Example: `blade file preview report.pdf
blade file preview slides.pptx --pages 1-3 --output 预览图/汇报`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			input := args[0]
			resolvedKind, err := previewKind(input, kind)
			if err != nil {
				return err
			}
			if output == "" {
				base := strings.TrimSuffix(filepath.Base(input), filepath.Ext(input))
				output = filepath.Join("预览图", base)
			}
			processArgs := []string{
				"-c", documentPreviewScript,
				"--in", input,
				"--out", output,
				"--kind", resolvedKind,
				"--dpi", fmt.Sprint(dpi),
				"--max-pages", fmt.Sprint(maxPages),
			}
			if pages != "" {
				processArgs = append(processArgs, "--pages", pages)
			}
			process := exec.Command("python3", processArgs...)
			process.Stdout = cmd.OutOrStdout()
			process.Stderr = cmd.ErrOrStderr()
			return process.Run()
		},
	}
	c.Flags().StringVarP(&output, "output", "o", "", "页面图片输出目录")
	c.Flags().StringVar(&kind, "kind", "auto", "输入类型：auto、pdf、office、html")
	c.Flags().StringVar(&pages, "pages", "", "页码范围，例如 1-3,5")
	c.Flags().IntVar(&dpi, "dpi", 150, "图片 DPI")
	c.Flags().IntVar(&maxPages, "max-pages", 20, "最多渲染页数")
	return c
}

func previewKind(filePath, requested string) (string, error) {
	if requested != "auto" {
		if requested == "pdf" || requested == "office" || requested == "html" {
			return requested, nil
		}
		return "", fmt.Errorf("--kind 只支持 auto、pdf、office、html")
	}
	switch strings.ToLower(filepath.Ext(filePath)) {
	case ".pdf":
		return "pdf", nil
	case ".html", ".htm":
		return "html", nil
	case ".doc", ".docx", ".ppt", ".pptx", ".xls", ".xlsx", ".xlsm", ".xlsb", ".ods", ".csv", ".tsv":
		return "office", nil
	default:
		return "", fmt.Errorf("无法识别文件类型，请用 --kind 指定 pdf、office 或 html")
	}
}

func newFileInspectCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "inspect <file-path>",
		Short: "识别文件类型并返回有界结构概览",
		Example: `blade file inspect data/users.json
blade file inspect exports/sales.csv --json`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			summary, err := artifact.Inspect(args[0])
			if err != nil {
				return err
			}
			opts := currentFormatOptions()
			opts.CompactJSON = true
			return format.Render(os.Stdout, opts, summary, renderFileSummary)
		},
	}
}

func newFileQueryCmd() *cobra.Command {
	var keywords []string
	var filter string
	var sql string
	c := &cobra.Command{
		Use:   "query <file-path>",
		Short: "使用关键词、JQ 或只读 SQL 查询文件",
		Long: `三种查询方式必须且只能选择一种：
- --keywords：任意 UTF-8 文本的精确、区分大小写搜索，可重复传入；
- --filter：JSON、YAML、TOML 的 JQ 表达式；
- --sql：CSV、TSV、JSONL 的只读 SQL，文件映射为表 data。

查询结果较大时会完整保存到 data/query_results，并返回 result_file。后续请对该文件一次性投影所需字段，不要逐项或逐行读取。`,
		Example: `blade file query logs/service.log --keywords ERROR --keywords timeout
blade file query data/users.json --filter '.users[] | select(.active) | {id, name}'
blade file query exports/sales.csv --sql 'SELECT region, SUM(amount) AS total FROM data GROUP BY region'
blade file query data/users.json --filter '.metadata' --json --jq '.result'`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			selected := 0
			if len(keywords) > 0 {
				selected++
			}
			if strings.TrimSpace(filter) != "" {
				selected++
			}
			if strings.TrimSpace(sql) != "" {
				selected++
			}
			if selected != 1 {
				return fmt.Errorf("必须且只能选择一种查询方式：--keywords、--filter 或 --sql")
			}
			result, err := artifact.Query(args[0], artifact.QueryOptions{Keywords: keywords, Filter: filter, SQL: sql})
			if err != nil {
				return err
			}
			opts := currentFormatOptions()
			opts.CompactJSON = true
			return format.Render(os.Stdout, opts, result, renderFileQuery)
		},
	}
	c.Flags().StringArrayVar(&keywords, "keywords", nil, "精确搜索词，可重复传入（区分大小写）")
	c.Flags().StringVar(&filter, "filter", "", "JSON/YAML/TOML 的 JQ 表达式")
	c.Flags().StringVar(&sql, "sql", "", "CSV/TSV/JSONL 的只读 SQL（表名 data）")
	return c
}

func renderFileSummary(data any) string {
	summary, ok := data.(artifact.Summary)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	var b strings.Builder
	fmt.Fprintf(&b, "%s [%s]\n", summary.FilePath, summary.DetectedType)
	fmt.Fprintf(&b, "  size: %d bytes, %d chars, %d lines\n", summary.TotalBytes, summary.TotalChars, summary.TotalLines)
	if summary.RowCount > 0 || len(summary.Columns) > 0 {
		fmt.Fprintf(&b, "  table: %d rows, %d columns\n", summary.RowCount, len(summary.Columns))
		if len(summary.Columns) > 0 {
			fmt.Fprintf(&b, "  columns: %s\n", strings.Join(summary.Columns, ", "))
		}
	}
	if len(summary.Structure) > 0 {
		b.WriteString("  structure:\n")
		for _, item := range summary.Structure {
			fmt.Fprintf(&b, "    - %s\n", item)
		}
	}
	if strings.TrimSpace(summary.Sample) != "" {
		fmt.Fprintf(&b, "  sample:\n%s\n", indentText(summary.Sample, "    "))
	}
	fmt.Fprintf(&b, "  next: %s\n", summary.Guidance)
	return b.String()
}

func renderFileQuery(data any) string {
	result, ok := data.(artifact.QueryResult)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	var b strings.Builder
	fmt.Fprintf(&b, "%s [%s, %s]\n", result.FilePath, result.DetectedType, result.Mode)
	switch result.Mode {
	case "keywords":
		for _, item := range result.KeywordResults {
			fmt.Fprintf(&b, "  %s: %d matches", item.Keyword, item.MatchCount)
			if item.Truncated {
				fmt.Fprintf(&b, " (showing %d)", item.ReturnedMatches)
			}
			b.WriteString("\n")
			for _, match := range item.Matches {
				location := ""
				if match.LineStart > 0 {
					location = fmt.Sprintf("lines %d-%d", match.LineStart, match.LineEnd)
				} else if len(match.Path) > 0 {
					location = fmt.Sprintf("path %v", match.Path)
				}
				fmt.Fprintf(&b, "    - %s: %s\n", location, match.Snippet)
			}
		}
	case "filter":
		if result.Inline != nil && !*result.Inline {
			fmt.Fprintf(&b, "  items: %d\n", result.ItemCount)
			fmt.Fprintf(&b, "  result file: %s\n", result.ResultFile)
			fmt.Fprintf(&b, "  shape: %s\n", result.ResultShape)
			fmt.Fprintf(&b, "  preview: %s\n", result.Preview)
			fmt.Fprintf(&b, "  next: %s\n", result.RetryHint)
		} else {
			encoded, _ := json.Marshal(result.Result)
			b.Write(encoded)
			b.WriteString("\n")
		}
	case "sql":
		fmt.Fprintf(&b, "  rows: %d", result.ReturnedRows)
		if result.Truncated {
			b.WriteString(" (more rows available; narrow the query)")
		}
		b.WriteString("\n")
		if result.Inline != nil && !*result.Inline {
			fmt.Fprintf(&b, "  result file: %s\n", result.ResultFile)
			fmt.Fprintf(&b, "  preview: %s\n", result.Preview)
			fmt.Fprintf(&b, "  next: %s\n", result.RetryHint)
		} else {
			encoded, _ := json.Marshal(result.Rows)
			b.Write(encoded)
			b.WriteString("\n")
		}
	}
	return b.String()
}

func indentText(value, prefix string) string {
	return prefix + strings.ReplaceAll(value, "\n", "\n"+prefix)
}
