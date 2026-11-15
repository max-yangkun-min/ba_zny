package sessionmcp

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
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
	Questionnaire json.RawMessage `json:"questionnaire,omitempty"`
	Formatted     string          `json:"-"`
	Description   string          `json:"description"`
	Content       string          `json:"content"`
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
	guide := &ConnectorGuide{Description: metadata.Description, Content: content, Formatted: formatted}
	// Optional package resource; os.Root keeps symlinks inside the package boundary.
	file, err = root.Open("guide.json")
	if err == nil {
		defer file.Close()
		raw, readErr := io.ReadAll(io.LimitReader(file, 64001))
		if readErr != nil || len(raw) > 64000 || !utf8.Valid(raw) || !json.Valid(raw) {
			return nil, errors.New("连接设置定义无效")
		}
		var definition struct {
			Questions []struct {
				ID      string `json:"id"`
				Title   string `json:"title"`
				Default string `json:"default"`
				Topic   string `json:"topic"`
				Options []struct {
					Value string `json:"value"`
					Label string `json:"label"`
					Rule  string `json:"rule"`
				} `json:"options"`
			} `json:"questions"`
		}
		if json.Unmarshal(raw, &definition) != nil || len(definition.Questions) == 0 {
			return nil, errors.New("连接设置缺少题目")
		}
		ids := map[string]bool{}
		for _, question := range definition.Questions {
			if question.ID == "" || question.Title == "" || ids[question.ID] {
				return nil, errors.New("连接设置题目无效或重复")
			}
			ids[question.ID] = true
			found := false
			values := map[string]bool{}
			for _, option := range question.Options {
				if option.Value == "" || option.Label == "" || values[option.Value] || question.Topic != "" && option.Rule == "" {
					return nil, errors.New("连接设置选项无效或重复")
				}
				values[option.Value] = true
				if option.Value == question.Default {
					found = true
				}
			}
			if !found {
				return nil, errors.New("连接设置缺少默认选项")
			}
		}
		guide.Questionnaire = json.RawMessage(raw)
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, errors.New("连接设置定义不可读")
	}
	return guide, nil
}

func formatConnectorGuide(content string) string {
	lines := strings.Split(strings.TrimSuffix(content, "\n"), "\n")
	for i, line := range lines {
		lines[i] = fmt.Sprintf("%6d\t%s", i+1, line)
	}
	sum := sha256.Sum256([]byte(content))
	return strings.Join(lines, "\n") + "\n\n[checksum: " + hex.EncodeToString(sum[:]) + "]"
}

// ReadConnectorGuide uses the current account/package admission, never sandbox files.
func (s *Store) ReadConnectorGuide(ctx context.Context, id Identity, name string) (*ConnectorGuide, error) {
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
			return &ConnectorGuide{Description: source.Guide.Description, Content: source.Guide.Content, Questionnaire: source.Guide.Questionnaire}, nil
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
