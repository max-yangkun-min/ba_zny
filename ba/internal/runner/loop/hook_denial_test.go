package loop

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type denyStartTool struct{ reason string }

func (*denyStartTool) Close() error { return nil }
func (*denyStartTool) Call(context.Context, string, string, string, map[string]any) ToolResult {
	panic("denied run called tool")
}
func (t *denyStartTool) ExecuteHook(context.Context, string, string, time.Duration) (int, string, error) {
	return 2, t.reason, nil
}

func TestChatStartDenialOutcome(t *testing.T) {
	for _, tc := range []struct {
		name     string
		headless bool
		schema   json.RawMessage
		reason   string
	}{
		{"interactive", false, nil, "blocked"},
		{"headless", true, nil, "blocked"},
		{"schema", true, json.RawMessage(`{"type":"object"}`), "blocked"},
		{"empty reason", true, nil, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			engine, queue, workspace, _ := childRunFixture(t, false)
			s := engine.Server.(childServer)
			s.spec.Message = json.RawMessage(`"start"`)
			s.spec.Headless, s.spec.OutputSchema = tc.headless, tc.schema
			engine.Server = wakeHookServer{s}
			model := &fakeModel{}
			engine.Model = model
			engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
				return &denyStartTool{tc.reason}, nil
			}
			ctx := context.Background()
			if _, err := queue.SubmitRun(ctx, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"}); err != nil {
				t.Fatal(err)
			}
			claims, err := queue.ClaimNew(ctx, "runner", 1)
			if err != nil || len(claims) != 1 {
				t.Fatalf("claims=%v err=%v", claims, err)
			}
			if err := engine.Run(ctx, claims[0]); err != nil {
				t.Fatal(err)
			}
			history, err := sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			reason := tc.reason
			if reason == "" {
				reason = "Denied by hook"
			}
			ends, replies := 0, 0
			for _, entry := range history.Entries {
				if entry.Kind == "message" {
					var msg map[string]any
					_ = json.Unmarshal(entry.Message, &msg)
					if msg["role"] == "assistant" && msg["content"] == reason {
						replies++
					}
				}
				if entry.Kind != "run_end" {
					continue
				}
				ends++
				status := `"completed"`
				if tc.headless {
					status = `"failed"`
				}
				if string(entry.Extra["status"]) != status || string(entry.Extra["finish_reason"]) != `"chat_start_denied"` {
					t.Fatalf("outcome=%+v", entry)
				}
				if tc.headless {
					var result map[string]any
					if err := json.Unmarshal(entry.Extra["structured_result"], &result); err != nil {
						t.Fatal(err)
					}
					if result["err_msg"] != "未通过 submit_result 交付最终结果" || result["description"] != "提交缺失" {
						t.Fatalf("result=%v", result)
					}
					value, present := result["result"]
					if present != (tc.schema == nil) || present && value != reason {
						t.Fatalf("result=%v", result)
					}
				} else if len(entry.Extra["structured_result"]) != 0 {
					t.Fatal("interactive denial gained structured result")
				}
			}
			if model.calls != 0 || ends != 1 || replies != 1 {
				t.Fatalf("model=%d ends=%d replies=%d", model.calls, ends, replies)
			}
		})
	}
}
