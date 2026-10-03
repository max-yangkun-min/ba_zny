package tools

import (
	"fmt"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"gopkg.in/yaml.v3"
)

var skillMermaidBlock = regexp.MustCompile("(?s)```mermaid\\s*\\n(.*?)```")
var skillFlowchart = regexp.MustCompile(`^flowchart\s+(?:TB|TD|BT|LR|RL)`)
var skillQuotedNode = regexp.MustCompile(`[\[({][^\])}\n]*"[^\])}\n]*[\])}]`)

// validateSkillMD mirrors tool_host._plan_skill_validators.validate_skill_md.
// Both Write and Edit validate their candidate before any filesystem mutation.
func validateSkillMD(content string) (string, error) {
	content = strings.ReplaceAll(content, "\r\n", "\n")
	lines := strings.Split(content, "\n")
	if strings.TrimSpace(lines[0]) != "---" {
		return "", fmt.Errorf("SKILL.md 缺少 YAML frontmatter。")
	}
	end := 0
	for i := 1; i < len(lines); i++ {
		if strings.TrimSpace(lines[i]) == "---" {
			end = i
			break
		}
	}
	if end == 0 {
		return "", fmt.Errorf("SKILL.md 的 YAML frontmatter 未正确结束。")
	}
	var document yaml.Node
	if err := yaml.Unmarshal([]byte(strings.Join(lines[1:end], "\n")), &document); err != nil {
		return "", fmt.Errorf("SKILL.md 的 YAML frontmatter 不合法：%w", err)
	}
	if len(document.Content) == 0 || document.Content[0].Kind != yaml.MappingNode {
		return "", fmt.Errorf("SKILL.md 的 YAML frontmatter 必须是对象。")
	}
	if err := checkSkillYAMLTags(&document); err != nil {
		return "", fmt.Errorf("SKILL.md 的 YAML frontmatter 不合法：%w", err)
	}
	// PyYAML accepts repeated keys, with the last value taking precedence.
	root := document.Content[0]
	seen := map[string]bool{}
	for i := len(root.Content) - 2; i >= 0; i -= 2 {
		key := root.Content[i].Value
		if seen[key] {
			root.Content = append(root.Content[:i], root.Content[i+2:]...)
		}
		seen[key] = true
	}
	var frontmatter map[string]skillYAMLString
	if err := document.Decode(&frontmatter); err != nil {
		return "", fmt.Errorf("SKILL.md 的 YAML frontmatter 不合法：%w", err)
	}
	name := string(frontmatter["name"])
	if strings.TrimSpace(name) == "" {
		return "", fmt.Errorf("SKILL.md frontmatter 中的 name 必须是非空字符串。")
	}
	description := string(frontmatter["description"])
	if strings.TrimSpace(description) == "" {
		return "", fmt.Errorf("SKILL.md frontmatter 中的 description 必须是非空字符串。")
	}
	if _, ok := skillSection(content, "何时使用"); !ok {
		return "", fmt.Errorf("SKILL.md 缺少必选章节：## 何时使用。")
	}
	workflow, ok := skillSection(content, "执行流程")
	if !ok {
		return "", fmt.Errorf("SKILL.md 缺少必选章节：## 执行流程。")
	}
	blocks := skillMermaidBlock.FindAllStringSubmatch(workflow, -1)
	if len(blocks) == 0 {
		return "", fmt.Errorf("SKILL.md 的 ## 执行流程 章节必须包含 Mermaid 代码块。")
	}
	for _, match := range blocks {
		firstLine := ""
		for _, line := range strings.Split(match[1], "\n") {
			if firstLine = strings.TrimSpace(line); firstLine != "" {
				break
			}
		}
		direction := skillFlowchart.FindString(firstLine)
		if direction == "" {
			continue
		}
		// Python's word boundary is Unicode-aware; Go regexp's is ASCII-only.
		if next, _ := utf8.DecodeRuneInString(firstLine[len(direction):]); next == '_' || unicode.IsLetter(next) || unicode.IsNumber(next) {
			continue
		}
		if skillQuotedNode.MatchString(match[1]) {
			return "", fmt.Errorf("SKILL.md 的 Mermaid 节点文本不能直接包含英文双引号。请改用中文引号（如 B[回复“喵”]），或去掉引号。")
		}
		return fmt.Sprintf("解析结果: 技能名称 %s\n- 已识别必选章节：何时使用、执行流程\n- 已检测 Mermaid %s", strings.TrimSpace(name), firstLine), nil
	}
	return "", fmt.Errorf("SKILL.md 的 Mermaid 代码块必须以合法的 flowchart 方向开头（如 TD、LR、TB、RL）。")
}

type skillYAMLString string

func (s *skillYAMLString) UnmarshalYAML(node *yaml.Node) error {
	if node.Kind != yaml.ScalarNode || node.Tag != "!!str" {
		return nil
	}
	// Preserve safe_load's YAML 1.1 booleans while keeping explicitly quoted
	// or !!str-tagged text valid. Binary and timestamp scalars are not strings.
	if node.Style == 0 {
		switch strings.ToLower(node.Value) {
		case "yes", "no", "on", "off":
			return nil
		}
	}
	*s = skillYAMLString(node.Value)
	return nil
}

func checkSkillYAMLTags(node *yaml.Node) error {
	switch node.Tag {
	case "", "!!map", "!!seq", "!!str", "!!null", "!!bool", "!!int", "!!float", "!!timestamp", "!!binary", "!!merge", "!!set", "!!omap", "!!pairs":
	default:
		return fmt.Errorf("不支持的 YAML tag: %s", node.Tag)
	}
	for _, child := range node.Content {
		if err := checkSkillYAMLTags(child); err != nil {
			return err
		}
	}
	return nil
}

func skillSection(content, title string) (string, bool) {
	lines := strings.Split(content, "\n")
	for i, line := range lines {
		if strings.TrimRightFunc(line, unicode.IsSpace) != "## "+title || i == len(lines)-1 {
			continue
		}
		end := i + 1
		for end < len(lines) && !strings.HasPrefix(lines[end], "## ") {
			end++
		}
		return strings.Join(lines[i+1:end], "\n"), true
	}
	return "", false
}
