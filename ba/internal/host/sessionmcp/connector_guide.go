package sessionmcp

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"gopkg.in/yaml.v3"
)

const ConnectorGuideTool = "connector_read_guide"
const ConnectorGuideURI = "blade-connector://guide"

type ConnectorGuide struct {
	Formatted   string `json:"-"`
	Description string `json:"description"`
	Content     string `json:"content"`
}

func loadConnectorGuide(root *os.Root, path string) (*ConnectorGuide, error) {
	if !filepath.IsLocal(path) || strings.Contains(path, "\\") {
		return nil, errors.New("说明书必须使用包内相对路径")
	}
	file, err := root.Open(path)
	if err != nil {
		return nil, errors.New("连接器说明书不存在或超出包目录")
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() > 80000 {
		return nil, errors.New("连接器说明书超过 20000 字符读取阈值")
	}
	data, err := io.ReadAll(io.LimitReader(file, 80001))
	if err != nil || !utf8.Valid(data) {
		return nil, errors.New("连接器说明书必须是 UTF-8 文本")
	}
	content := strings.ReplaceAll(string(data), "\r\n", "\n")
	parts := strings.SplitN(content, "\n", 2)
	if len(parts) != 2 || parts[0] != "---" {
		return nil, errors.New("连接器说明书缺少 frontmatter")
	}
	header, _, ok := strings.Cut(parts[1], "\n---\n")
	var metadata struct {
		Name        string `yaml:"name"`
		Description string `yaml:"description"`
	}
	if !ok || yaml.Unmarshal([]byte(header), &metadata) != nil || strings.TrimSpace(metadata.Name) == "" || strings.TrimSpace(metadata.Description) == "" {
		return nil, errors.New("连接器说明书需要 name 和 description")
	}
	formatted := formatConnectorGuide(content)
	if utf8.RuneCountInString(formatted) > 20000 {
		return nil, errors.New("连接器说明书超过 20000 字符读取阈值（含行号与 checksum）")
	}
	return &ConnectorGuide{Description: metadata.Description, Content: content, Formatted: formatted}, nil
}

func formatConnectorGuide(content string) string {
	lines := strings.Split(strings.TrimSuffix(content, "\n"), "\n")
	for i, line := range lines {
		lines[i] = fmt.Sprintf("%6d\t%s", i+1, line)
	}
	sum := sha256.Sum256([]byte(content))
	return strings.Join(lines, "\n") + "\n\n[checksum: " + hex.EncodeToString(sum[:]) + "]"
}

func (g *ConnectorGuide) section(section string) (string, error) {
	if section == "" {
		return g.Content, nil
	}
	if section != "first-connection" {
		return "", errors.New("说明书小节不存在")
	}
	lines := strings.Split(g.Content, "\n")
	start := -1
	fenced := false
	for i, line := range lines {
		if strings.HasPrefix(line, "```") || strings.HasPrefix(line, "~~~") {
			fenced = !fenced
			continue
		}
		if fenced {
			continue
		}
		if line == "## 首次连接引导" {
			start = i
			continue
		}
		if start >= 0 && (strings.HasPrefix(line, "## ") || strings.HasPrefix(line, "# ")) {
			return strings.Join(lines[start:i], "\n"), nil
		}
	}
	if start >= 0 {
		return strings.Join(lines[start:], "\n"), nil
	}
	return "", errors.New("说明书没有首次连接引导小节")
}

// ReadConnectorGuide uses the current account/package admission, never sandbox files.
func (s *Store) ReadConnectorGuide(ctx context.Context, id Identity, name, section string) (*ConnectorGuide, error) {
	if !ValidConnectorName(name) {
		return nil, domainError("连接器名称无效")
	}
	org, _, err := s.owner(ctx, id)
	if err != nil {
		return nil, err
	}
	sources, err := s.pluginSources(ctx, id, name, org, AgentPurpose)
	if err != nil {
		return nil, err
	}
	for _, source := range sources {
		if source.Status == "可用" && source.Guide != nil {
			content, err := source.Guide.section(section)
			if err != nil {
				return nil, err
			}
			return &ConnectorGuide{Description: source.Guide.Description, Content: content}, nil
		}
	}
	return nil, domainError("连接器说明书不可用，请先连接账号")
}

func guideTool(admitted Admission) *mcp.Tool {
	if admitted.Guide == nil || admitted.Status != "可用" {
		return nil
	}
	return &mcp.Tool{Name: ConnectorGuideTool, Title: "读取连接器说明书", Description: admitted.Guide.Description + "。使用此连接器前先读取说明书。", InputSchema: map[string]any{"type": "object", "properties": map[string]any{}, "additionalProperties": false}}
}
func withGuideTool(tools []*mcp.Tool, admitted Admission) []*mcp.Tool {
	if tool := guideTool(admitted); tool != nil {
		return append(tools, tool)
	}
	return tools
}
func readGuideResult(admitted Admission, args map[string]any) (*mcp.CallToolResult, error) {
	if admitted.Guide == nil || admitted.Status != "可用" {
		return nil, domainError("连接器说明书不可用，请先连接账号")
	}
	if len(args) != 0 {
		return nil, domainError("读取说明书不接受参数")
	}
	return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: admitted.Guide.formattedText()}}}, nil
}

func (g *ConnectorGuide) formattedText() string {
	if g.Formatted != "" {
		return g.Formatted
	}
	return formatConnectorGuide(g.Content)
}
