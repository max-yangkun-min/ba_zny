package tools

import (
	"bytes"
	"errors"
	"fmt"
	"strings"

	"gopkg.in/yaml.v3"
)

func normalizePlan(content string) (string, error) {
	var node yaml.Node
	if err := yaml.Unmarshal([]byte(content), &node); err != nil {
		return "", fmt.Errorf("PLAN.yaml YAML 语法不合法，拒绝写入: %w", err)
	}
	if err := validatePlanNode(&node); err != nil {
		return "", fmt.Errorf("PLAN.yaml 校验失败，拒绝写入: %w", err)
	}
	root := node.Content[0]
	steps := field(root, "steps")
	assignPlanIDs(steps, "")
	var buf bytes.Buffer
	encoder := yaml.NewEncoder(&buf)
	encoder.SetIndent(2)
	if err := encoder.Encode(&node); err != nil {
		return "", err
	}
	if err := encoder.Close(); err != nil {
		return "", err
	}
	return buf.String(), nil
}

func validatePlan(content string) error {
	var node yaml.Node
	if err := yaml.Unmarshal([]byte(content), &node); err != nil {
		return fmt.Errorf("PLAN.yaml YAML 语法不合法: %w", err)
	}
	if err := validatePlanNode(&node); err != nil {
		return fmt.Errorf("PLAN.yaml 校验失败: %w", err)
	}
	return nil
}

func validatePlanNode(document *yaml.Node) error {
	var decoded any
	if err := document.Decode(&decoded); err != nil {
		return fmt.Errorf("YAML 包含无效引用或结构: %w", err)
	}
	if len(document.Content) == 0 || document.Content[0].Kind != yaml.MappingNode {
		return errors.New("顶层结构必须是对象")
	}
	root := document.Content[0]
	var problems []string
	for _, name := range []string{"title", "objective"} {
		if !nonempty(field(root, name)) {
			problems = append(problems, name+" 必须是非空字符串")
		}
	}
	steps := field(root, "steps")
	if steps == nil {
		problems = append(problems, "steps 为必填字段")
	} else {
		validateSteps(steps, "steps", true, &problems)
	}
	if notes := field(root, "notes"); notes != nil {
		validateStringList(notes, "notes", &problems)
	}
	if len(problems) != 0 {
		return errors.New(strings.Join(problems, "\n- "))
	}
	return nil
}

func validateSteps(steps *yaml.Node, path string, required bool, problems *[]string) {
	steps = resolveAlias(steps)
	if steps.Kind != yaml.SequenceNode {
		*problems = append(*problems, path+" 必须是列表")
		return
	}
	if required && len(steps.Content) == 0 {
		*problems = append(*problems, path+" 不能为空")
	}
	for index, step := range steps.Content {
		step = resolveAlias(step)
		name := fmt.Sprintf("%s[%d]", path, index+1)
		if step.Kind != yaml.MappingNode {
			*problems = append(*problems, name+" 必须是对象")
			continue
		}
		if !nonempty(field(step, "label")) {
			*problems = append(*problems, name+".label 必须是非空字符串")
		}
		skill := field(step, "skill")
		if skill != nil && !isNull(skill) && !nonempty(skill) {
			*problems = append(*problems, name+".skill 必须是非空字符串")
		}
		if done := field(step, "done_when"); done != nil && !isNull(done) {
			validateStringList(done, name+".done_when", problems)
		}
		children := field(step, "children")
		if children != nil && resolveAlias(children).Kind != yaml.SequenceNode {
			*problems = append(*problems, name+".children 必须是列表")
			continue
		}
		if children != nil && len(resolveAlias(children).Content) > 0 && (skill == nil || isNull(skill)) {
			*problems = append(*problems, name+".skill 为非叶子节点必填")
		}
		if status := field(step, "status"); status != nil && !isNull(status) {
			switch status.Value {
			case "pending", "running", "done", "failed":
			default:
				*problems = append(*problems, name+".status 必须是 pending、running、done、failed 之一")
			}
		}
		if children != nil {
			validateSteps(children, name+".children", false, problems)
		}
	}
}

func validateStringList(node *yaml.Node, path string, problems *[]string) {
	node = resolveAlias(node)
	if node.Kind != yaml.SequenceNode {
		*problems = append(*problems, path+" 必须是字符串列表")
		return
	}
	for index, item := range node.Content {
		if !nonempty(item) {
			*problems = append(*problems, fmt.Sprintf("%s[%d] 必须是非空字符串", path, index+1))
		}
	}
}

func nonempty(node *yaml.Node) bool {
	node = resolveAlias(node)
	return node != nil && node.Kind == yaml.ScalarNode && node.Tag == "!!str" && strings.TrimSpace(node.Value) != ""
}

func isNull(node *yaml.Node) bool { return resolveAlias(node).Tag == "!!null" }

func resolveAlias(node *yaml.Node) *yaml.Node {
	if node != nil && node.Kind == yaml.AliasNode && node.Alias != nil {
		return node.Alias
	}
	return node
}

func field(node *yaml.Node, name string) *yaml.Node {
	node = resolveAlias(node)
	if node == nil || node.Kind != yaml.MappingNode {
		return nil
	}
	for index := 0; index+1 < len(node.Content); index += 2 {
		if node.Content[index].Value == name {
			return node.Content[index+1]
		}
	}
	return nil
}

func assignPlanIDs(steps *yaml.Node, prefix string) {
	steps = resolveAlias(steps)
	if steps == nil || steps.Kind != yaml.SequenceNode {
		return
	}
	for index, step := range steps.Content {
		step = resolveAlias(step)
		if step.Kind != yaml.MappingNode {
			continue
		}
		id := fmt.Sprint(index + 1)
		if prefix != "" {
			id = prefix + "." + id
		}
		value := field(step, "id")
		if value != nil {
			value.Kind, value.Tag, value.Value = yaml.ScalarNode, "!!str", id
		} else {
			step.Content = append(step.Content, &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: "id"},
				&yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: id})
		}
		assignPlanIDs(field(step, "children"), id)
	}
}
