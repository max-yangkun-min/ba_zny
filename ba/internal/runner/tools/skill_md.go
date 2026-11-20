package tools

import (
	"fmt"
	"strings"
	"unicode/utf8"

	"gopkg.in/yaml.v3"
)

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
	text := strings.TrimSuffix(content, "\n")
	lineCount := strings.Count(text, "\n") + 1
	checksumChars := len("\n\n[checksum: ]") + len(checksum(text))
	if utf8.RuneCountInString(text)+7*lineCount+checksumChars > maxReadTextChars {
		return "", fmt.Errorf("SKILL.md 含行号与校验值后超过 Read 的 20000 字符上限，请把细节移到单独的参考文件。")
	}
	return fmt.Sprintf("解析结果: 技能名称 %s", strings.TrimSpace(name)), nil
}

type skillYAMLString string

func (s *skillYAMLString) UnmarshalYAML(node *yaml.Node) error {
	if node.Kind != yaml.ScalarNode || node.Tag != "!!str" {
		return nil
	}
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
