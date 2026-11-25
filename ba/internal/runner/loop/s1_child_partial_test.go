package loop

import (
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type partialChildModel struct {
	parent, child int
	fail          bool
}

func (m *partialChildModel) Complete(_ context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	isChild := strings.Contains(req.Messages[0].(map[string]any)["content"].(string), "child prompt")
	if !isChild {
		m.parent++
		if m.parent > 1 {
			return llm.Message{Role: "assistant", Content: "done"}, nil
		}
		call := llm.ToolCall{ID: "agent-1", Type: "function"}
		call.Function.Name = "Agent"
		call.Function.Arguments = `{"description":"check","prompt":"inspect"}`
		return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}}, nil
	}
	m.child++
	if m.child > 1 {
		return llm.Message{Role: "assistant", Content: "recovered"}, nil
	}
	call := llm.ToolCall{ID: "child-bad", Type: "function"}
	call.Function.Name = "Read"
	call.Function.Arguments = `{"path": nope}`
	answer := llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}}
	if m.fail {
		answer.Content = "child partial"
		answer.Reasoning = "child thinking"
		answer.Blocks = []llm.ResponseBlock{{"type": "text", "text": "child partial"}}
		return answer, llm.ErrIdle
	}
	return answer, nil
}

func TestChildMalformedAndPartialNeverExecute(t *testing.T) {
	for _, fail := range []bool{false, true} {
		t.Run(map[bool]string{false: "malformed", true: "partial"}[fail], func(t *testing.T) {
			engine, queue, workspace, _ := childRunFixture(t, false)
			engine.Server = hookChildServer{childServer: engine.Server.(childServer)}
			model := &partialChildModel{fail: fail}
			engine.Model = model
			tool := &s1CountingTool{}
			engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
				return tool, nil
			}
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "child-invalid", Kind: "start"})
			if err := engine.Run(context.Background(), claim); err != nil {
				t.Fatal(err)
			}
			if tool.calls != 0 {
				t.Fatalf("invalid child call executed %d times", tool.calls)
			}
			entries, err := sessions.Read(filepath.Join(workspace, "s1", ".blade/history/session.jsonl"))
			if err != nil {
				t.Fatal(err)
			}
			paired, partial, parentGuidance := false, false, false
			for _, entry := range entries {
				var msg map[string]any
				_ = json.Unmarshal(entry.Message, &msg)
				if msg["role"] == "tool" && msg["tool_call_id"] == "child-bad" {
					paired = true
					if msg["_error"] != true {
						t.Fatalf("unpaired failure: %v", msg)
					}
				}
				if msg["role"] == "tool" && msg["tool_call_id"] == "agent-1" && msg["_error"] == true {
					content, _ := msg["content"].(string)
					parentGuidance = strings.Contains(content, "模型长时间未返回")
				}
				if msg["content"] == "child partial" {
					partial = true
					if msg["_error"] != true || msg["_error_message"] != llm.SafeProviderErrorMessage(llm.ErrIdle) || msg["_reasoning"] != "child thinking" || msg["_parent_fork_tool_call_id"] != "agent-1" || msg["_blocks"] == nil || entry.Timestamp == "" {
						t.Fatalf("partial lost metadata: %+v %v", entry, msg)
					}
				}
			}
			if !paired || (fail && (!partial || !parentGuidance)) {
				t.Fatalf("paired=%v partial=%v parent_guidance=%v", paired, partial, parentGuidance)
			}
		})
	}
}
