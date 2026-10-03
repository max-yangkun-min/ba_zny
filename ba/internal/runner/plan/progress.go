// Package plan updates PLAN.yaml after a runner step using the model's
// update_plan_status tool. File I/O stays in the session execution environment.
package plan

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"gopkg.in/yaml.v3"
)

type Files interface {
	ReadPlan(context.Context) ([]byte, error)
	// WritePlan is called by Review while PlanMutex is held.
	WritePlan(context.Context, []byte) error
	PlanMutex() *sync.Mutex
}

type Model interface {
	Complete(context.Context, llm.Request, func(llm.DeltaEvent)) (llm.Message, error)
}

var statusTool = map[string]any{"type": "function", "function": map[string]any{
	"name": "update_plan_status", "description": "更新 plan 中 step 的执行状态",
	"parameters": map[string]any{"type": "object", "properties": map[string]any{
		"updates": map[string]any{"type": "array", "items": map[string]any{"type": "object", "properties": map[string]any{
			"id": map[string]any{"type": "string"}, "status": map[string]any{"type": "string", "enum": []string{"pending", "running", "done", "failed"}},
		}, "required": []string{"id", "status"}}},
	}, "required": []string{"updates"}},
}}

const prompt = `你是 plan 进度追踪器。请结合完整对话上下文，判断 PLAN.yaml 中哪些 step 的状态发生了变化。

当前完整 PLAN.yaml（包含 done_when 验收标准）：
` + "```yaml\n%s\n```" + `

状态定义：pending 尚未开始；running 正在进行中；done 已完成；failed 与该 step 直接相关的失败。
只报告状态变化的 step，无变化时返回空数组。有 done_when 的 step 必须所有条件满足才能标记为 done。
不要因为提到某个 step 或描述意图就标记为 done。调用 update_plan_status 工具返回判断。`

// Review returns a durable plan_status entry after the file write. A missing
// plan, unavailable tracker model, or failed review leaves the run untouched.
func Review(ctx context.Context, files Files, model Model, spec serverapi.RunSpec, credential serverapi.Credential, conversation []any, triggerTool ...string) (*sessions.Entry, error) {
	identity := llm.CallIdentityFromContext(ctx)
	identity.CallRole = "meta:plan"
	if identity.SessionID == "" {
		identity.SessionID, identity.UserID = spec.SessionID, spec.UserID
	}
	ctx = llm.WithCallIdentity(ctx, identity)
	provider := spec.PlanProgressProvider
	if files == nil || model == nil || spec.Mode != "executing" || provider.Model == "" {
		return nil, nil
	}
	content, err := files.ReadPlan(ctx)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	initialContent := append([]byte(nil), content...)
	var document map[string]any
	if yaml.Unmarshal(content, &document) != nil {
		return nil, nil
	}
	var node yaml.Node
	if yaml.Unmarshal(content, &node) != nil {
		return nil, nil
	}
	steps, ok := document["steps"].([]any)
	if !ok {
		return nil, nil
	}
	history := conversation
	if len(history) > 40 {
		history = history[len(history)-40:]
	}
	messages := make([]any, 0, len(history)+2)
	messages = append(messages, map[string]any{"role": "system", "content": strings.Replace(prompt, "%s", string(content), 1)})
	for _, original := range history {
		message, ok := original.(map[string]any)
		if !ok {
			continue
		}
		messages = append(messages, clipMessage(message))
	}
	if len(triggerTool) > 0 && triggerTool[0] == "finalize" {
		lastOutput := ""
		for index := len(history) - 1; index >= 0; index-- {
			message, _ := history[index].(map[string]any)
			if message["role"] == "assistant" {
				lastOutput, _ = message["content"].(string)
				if strings.TrimSpace(lastOutput) != "" {
					break
				}
			}
		}
		messages = append(messages, map[string]any{"role": "user", "content": "智能体已完成本轮对话。请逐一审查 PLAN.yaml 中每个 step 的状态：\n" +
			"1. 对照 done_when 条件和对话内容，判断是否有 step 应从 running 变为 done\n" +
			"2. 对照对话中的失败信息，判断是否有 step 应标记为 failed\n" +
			"3. 特别关注最后几轮对话中完成的工作\n无变化则返回空数组。\n\n" +
			"智能体最终输出：\n" + clipRunes(lastOutput, "")})
	} else {
		messages = append(messages, map[string]any{"role": "user", "content": "根据以上对话进展，判断 plan 中哪些 step 的状态发生了变化。"})
	}
	// Plan review uses text evidence; never forward session media URLs.
	options := provider.MessageOptions(credential.PlanLLMAPIBase)
	options.SupportsVision = false
	providerMessages, err := llm.NormalizeMessages(messages, options)
	if err != nil {
		return nil, err
	}
	response, err := model.Complete(ctx, provider.Request(llm.Request{
		URL: credential.PlanLLMAPIBase, APIKey: credential.PlanLLMAPIKey,
		Messages: providerMessages, Tools: []any{statusTool},
		Headers: credential.PlanLLMHeaders, ExtraBody: credential.PlanLLMExtraBody}), nil)
	if err != nil || len(response.ToolCalls) == 0 {
		return nil, nil
	}
	var payload struct {
		Updates []struct {
			ID     string `json:"id"`
			Status string `json:"status"`
		} `json:"updates"`
	}
	if json.Unmarshal([]byte(response.ToolCalls[0].Function.Arguments), &payload) != nil {
		return nil, nil
	}
	// The model judged the initial snapshot. Never overwrite a foreground edit
	// based on that stale judgment. Keep the check and write under one lock.
	mu := files.PlanMutex()
	mu.Lock()
	defer mu.Unlock()
	content, err = files.ReadPlan(ctx)
	if err != nil {
		return nil, err
	}
	if !bytes.Equal(content, initialContent) {
		return nil, nil
	}
	document = nil
	node = yaml.Node{}
	if yaml.Unmarshal(content, &document) != nil || yaml.Unmarshal(content, &node) != nil {
		return nil, err
	}
	steps, ok = document["steps"].([]any)
	if !ok {
		return nil, nil
	}
	index := make(map[string]map[string]any)
	indexSteps(steps, index)
	applied := make(map[string]string)
	for _, update := range payload.Updates {
		step := index[update.ID]
		if step == nil {
			continue
		}
		current, _ := step["status"].(string)
		if current == "" {
			current = "pending"
		}
		if !allowed(current, update.Status) {
			continue
		}
		step["status"] = update.Status
		applied[update.ID] = update.Status
	}
	propagate(steps, applied)
	if len(applied) == 0 {
		return nil, nil
	}
	applyNodeStatuses(&node, applied)
	var buf bytes.Buffer
	encoder := yaml.NewEncoder(&buf)
	encoder.SetIndent(planIndent(content))
	if err := encoder.Encode(&node); err != nil {
		return nil, err
	}
	if err := encoder.Close(); err != nil {
		return nil, err
	}
	updated := buf.Bytes()
	if err := files.WritePlan(ctx, updated); err != nil {
		return nil, err
	}
	trigger := "text_output"
	if len(triggerTool) > 0 && triggerTool[0] != "" {
		trigger = triggerTool[0]
	}
	data, _ := json.Marshal(map[string]any{"plan_yaml": string(updated), "statuses": applied, "trigger_tool": trigger, "source_loop": "root"})
	return &sessions.Entry{Kind: "plan_status", LoopName: "root", Extra: map[string]json.RawMessage{"data": data}}, nil
}

// Snapshot reads the final plan state through the session execution
// environment. The server can consume this small run_end snapshot without
// trying to read a daemon user's local PLAN.yaml.
func Snapshot(ctx context.Context, files Files) map[string]string {
	if files == nil {
		return nil
	}
	content, err := files.ReadPlan(ctx)
	if err != nil {
		return nil
	}
	var document map[string]any
	if yaml.Unmarshal(content, &document) != nil {
		return nil
	}
	steps, _ := document["steps"].([]any)
	index := make(map[string]map[string]any)
	indexSteps(steps, index)
	statuses := make(map[string]string, len(index))
	for id, step := range index {
		if status, ok := step["status"].(string); ok {
			statuses[id] = status
		}
	}
	if len(statuses) == 0 {
		return nil
	}
	return statuses
}

func clipMessage(original map[string]any) map[string]any {
	message := make(map[string]any, len(original))
	for key, value := range original {
		message[key] = value
	}
	if message["role"] == "tool" {
		content := ""
		switch value := message["content"].(type) {
		case string:
			content = value
		case []any:
			parts := make([]string, 0, len(value))
			images := 0
			for _, item := range value {
				part, ok := item.(map[string]any)
				if !ok {
					parts = append(parts, strings.TrimSpace(toText(item)))
					continue
				}
				switch part["type"] {
				case "image", "image_url":
					images++
				case "text":
					parts = append(parts, strings.TrimSpace(toText(part["text"])))
				default:
					parts = append(parts, toText(part))
				}
			}
			content = strings.TrimSpace(strings.Join(parts, "\n"))
			if images > 0 {
				if content != "" {
					content += "\n"
				}
				content += "[omitted " + fmt.Sprint(images) + " image part(s)]"
			}
		}
		message["content"] = clipRunes(content, "\n...(truncated)")
	}
	if message["role"] == "assistant" && message["tool_calls"] != nil {
		encoded, _ := json.Marshal(message["tool_calls"])
		var calls []map[string]any
		if json.Unmarshal(encoded, &calls) == nil {
			for _, call := range calls {
				function, _ := call["function"].(map[string]any)
				if args, ok := function["arguments"].(string); ok {
					function["arguments"] = clipRunes(args, "...(truncated)")
				}
			}
			message["tool_calls"] = calls
		}
	}
	return message
}

func clipRunes(value, suffix string) string {
	runes := []rune(value)
	if len(runes) > 2000 {
		return string(runes[:2000]) + suffix
	}
	return value
}

func toText(value any) string {
	if value == nil {
		return ""
	}
	if text, ok := value.(string); ok {
		return text
	}
	encoded, _ := json.Marshal(value)
	return string(encoded)
}

func applyNodeStatuses(node *yaml.Node, statuses map[string]string) {
	if node.Kind == yaml.DocumentNode && len(node.Content) > 0 {
		applyNodeStatuses(node.Content[0], statuses)
		return
	}
	if node.Kind == yaml.SequenceNode {
		for _, child := range node.Content {
			applyNodeStatuses(child, statuses)
		}
		return
	}
	if node.Kind != yaml.MappingNode {
		return
	}
	var id string
	statusIndex := -1
	for index := 0; index+1 < len(node.Content); index += 2 {
		key, value := node.Content[index], node.Content[index+1]
		if key.Value == "id" {
			id = value.Value
		}
		if key.Value == "status" {
			statusIndex = index + 1
		}
		if key.Value == "steps" || key.Value == "children" {
			applyNodeStatuses(value, statuses)
		}
	}
	if status, ok := statuses[id]; ok && id != "" {
		if statusIndex >= 0 {
			value := node.Content[statusIndex]
			value.Kind, value.Tag, value.Value = yaml.ScalarNode, "!!str", status
		} else {
			value := &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: status}
			node.Content = append(node.Content, &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: "status"}, value)
		}
	}
}

func planIndent(content []byte) int {
	for _, line := range bytes.Split(content, []byte{'\n'}) {
		width := len(line) - len(bytes.TrimLeft(line, " "))
		if width >= 2 && width <= 8 {
			return width
		}
	}
	return 2
}

func indexSteps(steps []any, index map[string]map[string]any) {
	for _, raw := range steps {
		step, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		if id, ok := step["id"].(string); ok {
			index[id] = step
		}
		if children, ok := step["children"].([]any); ok {
			indexSteps(children, index)
		}
	}
}

func allowed(current, next string) bool {
	switch current {
	case "pending":
		return next == "running" || next == "done" || next == "failed"
	case "running":
		return next == "done" || next == "failed"
	case "done", "failed":
		return next == "running"
	}
	return false
}

func propagate(steps []any, applied map[string]string) {
	for _, raw := range steps {
		step, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		children, ok := step["children"].([]any)
		if !ok || len(children) == 0 {
			continue
		}
		propagate(children, applied)
		allDone := true
		valid := false
		for _, child := range children {
			item, ok := child.(map[string]any)
			if !ok {
				continue
			}
			valid = true
			if item["status"] != "done" {
				allDone = false
			}
		}
		if !valid || step["done_when"] != nil {
			continue
		}
		id, _ := step["id"].(string)
		if allDone && step["status"] != "done" {
			step["status"] = "done"
			applied[id] = "done"
		} else if !allDone && step["status"] == "done" {
			step["status"] = "running"
			applied[id] = "running"
		}
	}
}
