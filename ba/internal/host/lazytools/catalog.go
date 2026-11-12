package lazytools

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/url"
	"sort"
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
	ID           string `json:"id"`
	Description  string `json:"description"`
	Status       string `json:"status"`
	Tools        []Tool `json:"tools,omitempty"`
	ToolsVersion string `json:"tools_version,omitempty"`
}

// DefinitionVersion excludes search bindings and ignores catalog ordering.
func DefinitionVersion(tools []Tool) string {
	definitions := make([]Tool, 0, len(tools))
	for _, tool := range tools {
		definitions = append(definitions, Tool{Tool: tool.Tool, Description: tool.Description, InputSchema: tool.InputSchema, OutputSchema: tool.OutputSchema})
	}
	sort.Slice(definitions, func(i, j int) bool { return definitions[i].Tool < definitions[j].Tool })
	raw, err := json.Marshal(definitions)
	if err != nil {
		return ""
	}
	digest := sha256.Sum256(raw)
	return hex.EncodeToString(digest[:])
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

// CatalogVersion computes an internal digest over source IDs, statuses,
// descriptions, and tool definition versions across all sources (including
// sources beyond the text truncation cap) without exposing hashes to the model.
func CatalogVersion(sources []Source) string {
	type entry struct {
		ID           string `json:"id"`
		Status       string `json:"status"`
		ToolsVersion string `json:"tools_version,omitempty"`
	}
	items := make([]entry, 0, len(sources))
	for _, source := range sources {
		items = append(items, entry{
			ID:           source.ID,
			Status:       source.Status,
			ToolsVersion: source.ToolsVersion,
		})
	}
	sort.Slice(items, func(i, j int) bool { return items[i].ID < items[j].ID })
	raw, err := json.Marshal(items)
	if err != nil {
		return ""
	}
	digest := sha256.Sum256(raw)
	return hex.EncodeToString(digest[:])
}

func Text(sources []Source) string {
	var b strings.Builder
	b.WriteString(Introduction + "\n工具说明更新时目录会自动刷新，历史中的说明可能已过时；若参数或说明不匹配，请重新 lazy_tool_search 获取最新定义。\n")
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
