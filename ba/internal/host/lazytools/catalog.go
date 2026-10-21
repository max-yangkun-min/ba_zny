package lazytools

import (
	"fmt"
	"net/url"
	"strings"
)

const Introduction = "以下来源提供按需工具。使用 lazy_tool_search 搜索所需能力，获取工具的完整标识、说明和调用参数，再通过 lazy_tool_run 调用，或用 code_mode_run 编写程序，通过搜索返回的 codeName 批量调用并计算；程序只将 text 显式输出送回模型。"

type Tool struct {
	Tool         string `json:"tool"`
	Description  string `json:"description"`
	InputSchema  any    `json:"inputSchema,omitempty"`
	OutputSchema any    `json:"outputSchema,omitempty"`
	DirectName   string `json:"directName,omitempty"`
	CodeName     string `json:"codeName,omitempty"`
	Declaration  string `json:"declaration,omitempty"`
}
type Source struct {
	ID          string `json:"id"`
	Description string `json:"description"`
	Status      string `json:"status"`
	Tools       []Tool `json:"tools,omitempty"`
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
		return "", "", fmt.Errorf("请使用搜索结果中的完整工具标识")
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
		return "", "", fmt.Errorf("请原样使用搜索结果中的完整工具标识")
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
	b.WriteString(Introduction + "\n参数说明仍在上下文中时可直接调用。\n")
	for _, source := range sources {
		fmt.Fprintf(&b, "\n%s — %s（%s）\n", source.ID, ShortDescription(source.Description), source.Status)
	}
	runes := []rune(b.String())
	if len(runes) <= catalogTextRunes {
		return string(runes)
	}
	const notice = "\n来源目录已截断；lazy_tool_search 仍搜索全部可用来源。\n"
	prefix := string(runes[:catalogTextRunes-len([]rune(notice))])
	if end := strings.LastIndex(prefix, "\n"); end >= 0 {
		prefix = prefix[:end]
	}
	return prefix + notice
}
