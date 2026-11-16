package plan

import (
	"context"
	"encoding/json"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type memoryPlan struct {
	content []byte
	mu      sync.Mutex
}

func (f *memoryPlan) PlanMutex() *sync.Mutex { return &f.mu }

type lockedPlan struct {
	memoryPlan
	writes int
}

func (f *lockedPlan) WritePlan(ctx context.Context, content []byte) error {
	f.writes++
	return f.memoryPlan.WritePlan(ctx, content)
}

type editingModel struct{ edit func() }

func (m editingModel) Complete(context.Context, llm.Request, func(llm.DeltaEvent)) (llm.Message, error) {
	m.edit()
	return statusModel{}.Complete(context.Background(), llm.Request{}, nil)
}

func (f *memoryPlan) ReadPlan(context.Context) ([]byte, error) { return f.content, nil }
func (f *memoryPlan) WritePlan(_ context.Context, content []byte) error {
	f.content = content
	return nil
}

type statusModel struct{}

type captureModel struct{ request llm.Request }

func (m *captureModel) Complete(_ context.Context, request llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	m.request = request
	return llm.Message{}, nil
}

func (statusModel) Complete(context.Context, llm.Request, func(llm.DeltaEvent)) (llm.Message, error) {
	var call llm.ToolCall
	call.Function.Name = "update_plan_status"
	call.Function.Arguments = `{"updates":[{"id":"1.1","status":"done"},{"id":"1.2","status":"done"}]}`
	return llm.Message{ToolCalls: []llm.ToolCall{call}}, nil
}

func TestReviewUsesOwnProviderAndClipsHistory(t *testing.T) {
	files := &memoryPlan{content: []byte("title: T\nobjective: O\nsteps:\n- id: '1'\n  label: L\n")}
	model := &captureModel{}
	limit := 123
	spec := serverapi.RunSpec{Mode: "executing", PlanProgressProvider: serverapi.Provider{
		Model: "plan-model", RequestTimeoutSeconds: 42, VerifyTLS: new(bool), SupportsStreamUsage: true, MaxTokens: &limit, RequiresReasoningReplay: true, ReplayAssistantReasoningContent: true,
	}}
	credential := serverapi.Credential{LLMAPIBase: "https://chat", LLMAPIKey: "chat-key",
		PlanLLMAPIBase: "https://plan", PlanLLMAPIKey: "plan-key", PlanLLMHeaders: map[string]string{"X-Plan": "yes"}}
	conversation := []any{
		map[string]any{"role": "assistant", "content": "thinking", "_reasoning": "private", "tool_calls": []any{map[string]any{"id": "call-1", "function": map[string]any{"arguments": strings.Repeat("a", 2100)}}}},
		map[string]any{"role": "tool", "tool_call_id": "call-1", "content": []any{map[string]any{"type": "text", "text": strings.Repeat("b", 100)}, map[string]any{"type": "image_url", "image_url": "data:secret"}}},
	}
	if _, err := Review(context.Background(), files, model, spec, credential, conversation); err != nil {
		t.Fatal(err)
	}
	request := model.request
	if request.RequestTimeout != 42*time.Second || request.VerifyTLS == nil || *request.VerifyTLS || !request.StreamUsage {
		t.Fatalf("plan lost policy: %+v", request)
	}
	if request.URL != "https://plan" || request.APIKey != "plan-key" || request.Model != "plan-model" || request.MaxTokens == nil || *request.MaxTokens != limit || request.Headers["X-Plan"] != "yes" {
		t.Fatalf("wrong plan provider: %+v", request)
	}
	assistant := request.Messages[1].(map[string]any)
	tool := request.Messages[2].(map[string]any)
	if assistant["_reasoning"] != nil || assistant["reasoning_content"] != "private" || strings.Contains(tool["content"].(string), "data:secret") || !strings.Contains(tool["content"].(string), "[omitted 1 image part(s)]") {
		t.Fatalf("unclean plan messages: assistant=%v tool=%v", assistant, tool)
	}
}

func TestReviewUpdatesChildrenAndRollsUpParent(t *testing.T) {
	files := &memoryPlan{content: []byte("title: Plan\nobjective: Ship\nsteps:\n    - id: '1'\n      status: running # keep status comment\n      children:\n        - id: '1.1'\n          status: running\n        - id: '1.2'\n          status: pending\n")}
	spec := serverapi.RunSpec{Mode: "executing", PlanProgressProvider: serverapi.Provider{Model: "tracker"}}
	record, err := Review(context.Background(), files, statusModel{}, spec, serverapi.Credential{}, nil)
	if err != nil || record == nil {
		t.Fatalf("record=%v err=%v", record, err)
	}
	var data struct {
		Statuses map[string]string `json:"statuses"`
	}
	if err := json.Unmarshal(record.Extra["data"], &data); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"1", "1.1", "1.2"} {
		if data.Statuses[id] != "done" {
			t.Fatalf("missing completed step %s: %v", id, data.Statuses)
		}
		if got := Snapshot(context.Background(), files)[id]; got != "done" {
			t.Fatalf("run_end snapshot lost step %s: %q", id, got)
		}
	}
	output := string(files.content)
	if !strings.Contains(output, "status: done # keep status comment") || !strings.Contains(output, "\n    - id: '1'") || strings.Index(output, "title:") > strings.Index(output, "steps:") {
		t.Fatalf("plan field order, comment or indent changed: %s", output)
	}
}

func TestReviewSkipsStalePlanAfterForegroundEdit(t *testing.T) {
	files := &lockedPlan{memoryPlan: memoryPlan{content: []byte("title: P\nobjective: O\nsteps:\n- id: '1.1'\n  label: First\n  status: running\n")}}
	spec := serverapi.RunSpec{Mode: "executing", PlanProgressProvider: serverapi.Provider{Model: "tracker"}}
	model := editingModel{edit: func() {
		files.mu.Lock()
		files.content = []byte("title: P\nobjective: O\nsteps:\n- id: '1.1'\n  label: Foreground edit\n  status: running\n")
		files.mu.Unlock()
	}}
	record, err := Review(context.Background(), files, model, spec, serverapi.Credential{}, nil)
	if err != nil || record != nil || files.writes != 0 || !strings.Contains(string(files.content), "Foreground edit") {
		t.Fatalf("stale review overwrote foreground: record=%v err=%v writes=%d content=%s", record, err, files.writes, files.content)
	}
}

func TestReviewDropsSessionImageForNonVisionTracker(t *testing.T) {
	files := &memoryPlan{content: []byte("title: T\nsteps:\n- id: '1'\n  label: L\n")}
	model := &captureModel{}
	conversation := []any{map[string]any{"role": "user", "content": []any{
		map[string]any{"type": "text", "text": "请按图片执行"},
		map[string]any{"type": "image_url", "image_url": map[string]any{"url": "/api/sessions/s1/media/asset"}},
	}}}
	_, err := Review(context.Background(), files, model, serverapi.RunSpec{Mode: "executing",
		PlanProgressProvider: serverapi.Provider{Model: "fast", SupportsVision: false}}, serverapi.Credential{}, conversation)
	if err != nil {
		t.Fatal(err)
	}
	if len(model.request.Messages) != 2 {
		t.Fatalf("tracker should see system and one merged user message: %+v", model.request.Messages)
	}
	user := model.request.Messages[1].(map[string]any)
	parts, ok := user["content"].([]any)
	want := []any{
		map[string]any{"type": "text", "text": "请按图片执行"},
		map[string]any{"type": "text", "text": "[图片未发送给模型: 直接上传的图片]\n原因: 当前模型不支持图片输入。图片已保存到工作区路径: 直接上传的图片"},
		map[string]any{"type": "text", "text": "根据以上对话进展，判断 plan 中哪些 step 的状态发生了变化。"},
	}
	if user["role"] != "user" || !ok || !reflect.DeepEqual(parts, want) {
		t.Fatalf("tracker lost ordered input, image warning, or instruction: %+v", user)
	}
	for _, raw := range parts {
		part := raw.(map[string]any)
		if part["type"] != "text" || part["image_url"] != nil {
			t.Fatalf("tracker received image: %+v", part)
		}
	}
	if !strings.Contains(parts[1].(map[string]any)["text"].(string), "当前模型不支持图片输入") {
		t.Fatal("missing text-only explanation")
	}
	if conversation[0].(map[string]any)["content"].([]any)[1].(map[string]any)["image_url"] == nil {
		t.Fatal("normalization removed historical image")
	}
}

func TestReviewPreservesOpaqueReasoningDetails(t *testing.T) {
	files := &memoryPlan{content: []byte("title: T\nsteps:\n- id: '1'\n  label: L\n")}
	model := &captureModel{}
	spec := serverapi.RunSpec{Mode: "executing", PlanProgressProvider: serverapi.Provider{Model: "plan", RequiresReasoningReplay: true, ReplayAssistantReasoningContent: true, ReplayReasoningDetails: true}}
	details := []any{map[string]any{"type": "reasoning.encrypted", "data": "opaque", "signature": "signed"}}
	if _, err := Review(context.Background(), files, model, spec, serverapi.Credential{}, []any{map[string]any{"role": "assistant", "content": "answer", "_reasoning": "visible", "_reasoning_details": details}}); err != nil {
		t.Fatal(err)
	}
	assistant := model.request.Messages[1].(map[string]any)
	raw, _ := json.Marshal(assistant["reasoning_details"])
	if string(raw) != `[{"data":"opaque","signature":"signed","type":"reasoning.encrypted"}]` || assistant["reasoning_content"] != nil || assistant["_reasoning_details"] != nil {
		t.Fatalf("plan replay=%s message=%#v", raw, assistant)
	}
}

func TestPersonalPlanReviewUsesMainProviderAndCredentialTogether(t *testing.T) {
	for _, tracker := range []string{"platform-fast", ""} {
		t.Run("tracker="+tracker, func(t *testing.T) {
			files := &memoryPlan{content: []byte("steps:\n- id: '1'\n  label: private-plan\n")}
			model := &captureModel{}
			spec := serverapi.RunSpec{Mode: "executing", Provider: serverapi.Provider{Model: "personal-chat", ModelAuthMode: llm.PersonalModelAuthMode}, PlanProgressProvider: serverapi.Provider{Model: tracker}}
			credential := serverapi.Credential{LLMAPIBase: "https://personal.example/v1", LLMAPIKey: "personal-key", PlanLLMAPIBase: "https://platform.example/v1", PlanLLMAPIKey: "platform-key", PlanLLMHeaders: map[string]string{"X-User-ID": "platform-user"}}
			if _, e := Review(context.Background(), files, model, spec, credential, []any{map[string]any{"role": "user", "content": "private-conversation"}}); e != nil {
				t.Fatal(e)
			}
			request := model.request
			if request.ModelAuthMode != llm.PersonalModelAuthMode || request.Model != "personal-chat" || request.URL != credential.LLMAPIBase || request.APIKey != credential.LLMAPIKey || request.Headers["X-User-ID"] != "" {
				t.Fatalf("personal plan escaped its selected provider: %+v", request)
			}
			data, _ := json.Marshal(request.Messages)
			if !strings.Contains(string(data), "private-plan") || !strings.Contains(string(data), "private-conversation") {
				t.Fatalf("plan input was replaced: %s", data)
			}
		})
	}
}

func TestPersonalPlanReviewNeverUsesPlatformCredentialsWhenSnapshotIsIncomplete(t *testing.T) {
	for _, missing := range []string{"model", "base", "key"} {
		t.Run(missing, func(t *testing.T) {
			files := &memoryPlan{content: []byte("steps:\n- id: '1'\n  label: private\n")}
			model := &captureModel{}
			spec := serverapi.RunSpec{Mode: "executing", Provider: serverapi.Provider{Model: "personal-chat", ModelAuthMode: llm.PersonalModelAuthMode}, PlanProgressProvider: serverapi.Provider{Model: "platform-fast"}}
			credential := serverapi.Credential{LLMAPIBase: "https://personal.example/v1", LLMAPIKey: "personal-key", PlanLLMAPIBase: "https://platform.example/v1", PlanLLMAPIKey: "platform-key"}
			switch missing {
			case "model":
				spec.Provider.Model = ""
			case "base":
				credential.LLMAPIBase = ""
			case "key":
				credential.LLMAPIKey = ""
			}
			_, _ = Review(context.Background(), files, model, spec, credential, nil)
			if model.request.Model != "" || model.request.URL != "" {
				t.Fatalf("incomplete personal profile called another provider: %+v", model.request)
			}
		})
	}
}
