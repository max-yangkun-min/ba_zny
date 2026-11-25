package server

import (
	"encoding/json"
	"net/http"
	"strings"
	"sync/atomic"

	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
)

func configurePAModelRecovery(mux *http.ServeMux) *atomic.Bool {
	failure := &atomic.Bool{}
	mux.HandleFunc("POST /fixture/model-stream-failure", func(w http.ResponseWriter, r *http.Request) {
		var input struct{ Enabled bool }
		if json.NewDecoder(r.Body).Decode(&input) != nil {
			http.Error(w, "invalid fixture failure", 400)
			return
		}
		failure.Store(input.Enabled)
		w.WriteHeader(http.StatusNoContent)
	})
	return failure
}

func paModelRecoveryMessage(messages []any) (llm.Message, bool) {
	encoded, _ := json.Marshal(messages)
	var history []struct {
		Role    string         `json:"role"`
		Content any            `json:"content"`
		Calls   []llm.ToolCall `json:"tool_calls"`
	}
	_ = json.Unmarshal(encoded, &history)
	last := -1
	for i, message := range history {
		if message.Role == "user" {
			last = i
		}
	}
	if last < 0 {
		return llm.Message{}, false
	}
	content, _ := json.Marshal(history[last].Content)
	if strings.Contains(string(content), "history-preemption-source") {
		// This execution has no tool that can adopt its continuation on demand.
		return llm.Message{Role: "assistant", Content: "recovery complete"}, true
	}
	if !strings.Contains(string(content), "model-recovery-probe") {
		return llm.Message{}, false
	}
	called := map[string]bool{}
	for _, message := range history[last+1:] {
		for _, call := range message.Calls {
			called[call.Function.Name] = true
		}
	}
	actions := []struct{ name, args string }{
		{"record_activity", `{"requestId":"recovery-record","title":"恢复验证","showInActivities":true}`},
		{"set_feishu_forwarding", `{"requestId":"recovery-setting","mode":"needed"}`},
		{"send_user_message", `{"requestId":"recovery-publish","content":"model-recovery-probe restored"}`},
	}
	if strings.Contains(string(content), "bot-model-recovery-probe") {
		actions = []struct{ name, args string }{
			{"read_feishu_source_messages", `{}`},
			{"send_user_message", `{"requestId":"recovery-publish","content":"bot-model-recovery-probe restored"}`},
		}
	}
	for _, action := range actions {
		if !called[action.name] {
			call := llm.ToolCall{ID: "call-" + action.name, Type: "function"}
			call.Function.Name, call.Function.Arguments = action.name, action.args
			return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}}, true
		}
	}
	return llm.Message{Role: "assistant", Content: "recovery complete"}, true
}
