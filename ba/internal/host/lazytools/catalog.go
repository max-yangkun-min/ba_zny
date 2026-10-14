// Package lazytools owns the model-facing tool identifier and catalog projection.
package lazytools

import (
	"fmt"
	"net/url"
	"strings"
)

const Introduction = "以下工具可按需获取调用参数后调用。tool 是完整工具标识，可直接用于 lazy_tool_inspect 和 lazy_tool_run。"

type Tool struct {
	Tool        string `json:"tool"`
	Description string `json:"description"`
	InputSchema any    `json:"inputSchema,omitempty"`
}
type Source struct {
	ID          string `json:"id"`
	Description string `json:"description"`
	Status      string `json:"status"`
	Tools       []Tool `json:"tools"`
}

func ID(source, tool string) string {
	parts := strings.Split(source, "/")
	for i := range parts {
		parts[i] = url.PathEscape(parts[i])
	}
	return strings.Join(parts, "/") + "/" + url.PathEscape(tool)
}
func Parse(id string) (string, string, error) {
	i := strings.LastIndex(id, "/")
	if i <= 0 || i == len(id)-1 {
		return "", "", fmt.Errorf("请使用目录中的完整工具标识")
	}
	source, err := url.PathUnescape(id[:i])
	if err != nil {
		return "", "", err
	}
	tool, err := url.PathUnescape(id[i+1:])
	if err != nil {
		return "", "", err
	}
	if ID(source, tool) != id {
		return "", "", fmt.Errorf("请原样使用目录中的完整工具标识")
	}
	return source, tool, nil
}

const catalogTextRunes = 8000

func ShortDescription(description string) string {
	text := strings.Join(strings.Fields(description), " ")
	runes := []rune(text)
	if len(runes) <= 80 {
		return text
	}
	return string(runes[:79]) + "…"
}

func Text(sources []Source) string {
	var b strings.Builder
	b.WriteString(Introduction + "\n首次使用时先获取调用参数；参数说明仍在上下文中时可直接调用。用途仅为摘要；lazy_tool_list 可刷新目录和状态。\n")
	for _, source := range sources {
		fmt.Fprintf(&b, "\n%s — %s（%s）\n", source.ID, ShortDescription(source.Description), source.Status)
		for _, tool := range source.Tools {
			fmt.Fprintf(&b, "%s — %s\n", tool.Tool, ShortDescription(tool.Description))
		}
	}
	runes := []rune(b.String())
	if len(runes) <= catalogTextRunes {
		return string(runes)
	}
	const notice = "\n目录已截断，仅显示部分工具；未显示的工具仍可通过其完整标识调用，inspect 返回完整说明和参数。\n"
	prefix := string(runes[:catalogTextRunes-len([]rune(notice))])
	// Cut at a row boundary rather than showing a partial tool identifier.
	if end := strings.LastIndex(prefix, "\n"); end >= 0 {
		prefix = prefix[:end]
	}
	return prefix + notice
}
