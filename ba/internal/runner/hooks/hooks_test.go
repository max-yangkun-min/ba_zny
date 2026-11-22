package hooks

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"
)

type hookExec struct{ seen []string }

func (e *hookExec) ExecuteHook(_ context.Context, command, payload string, _ time.Duration) (int, string, error) {
	e.seen = append(e.seen, command+":"+payload)
	if command == "rewrite" {
		return 0, `{"tool_input":{"command":"safe"}}`, nil
	}
	return 2, "blocked", nil
}

func TestHooksMatchAndMergeInputWithDeny(t *testing.T) {
	exec := &hookExec{}
	configs := []json.RawMessage{json.RawMessage(`{"hooks":{"PreToolUse":[{"matcher":"^builtin:Bash$","hooks":[{"type":"command","command":"rewrite","timeout":2},{"type":"command","command":"deny","timeout":2}]}]}}`)}
	runner := New(configs, exec)
	result := runner.Run(context.Background(), Event{Name: "PreToolUse", SessionID: "s1", ToolName: "builtin:Bash", ToolInput: map[string]any{"command": "dangerous"}})
	if result.Decision != "deny" || result.Reason != "blocked" || result.ToolInput["command"] != "safe" {
		t.Fatalf("hook merge: %+v", result)
	}
	if len(exec.seen) != 2 || !strings.Contains(exec.seen[1], `"safe"`) {
		t.Fatalf("later hook did not receive updated input: %v", exec.seen)
	}
	_ = runner.Run(context.Background(), Event{Name: "PreToolUse", ToolName: "builtin:Read"})
	if len(exec.seen) != 2 {
		t.Fatalf("unmatched hook ran: %v", exec.seen)
	}
}

type failingExecutor func(context.Context, string, string, time.Duration) (int, string, error)

func (f failingExecutor) ExecuteHook(ctx context.Context, command, payload string, timeout time.Duration) (int, string, error) {
	return f(ctx, command, payload, timeout)
}

func TestHookFailurePreservesDenyAndIgnoresNonzeroOutput(t *testing.T) {
	for _, tc := range []struct {
		name, commands           string
		denied, canceled, failed bool
	}{
		{"exit", `{"command":"fail"}`, false, false, true},
		{"deny-first", `{"command":"deny"},{"command":"fail"}`, true, false, false},
		{"timeout", `{"command":"timeout"}`, false, false, true},
		{"cancel", `{"command":"cancel"}`, false, true, false},
		{"planning", `{"command":"planning"}`, false, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			r := New([]json.RawMessage{json.RawMessage(`{"hooks":{"ChatStart":[{"hooks":[` + tc.commands + `]}]}}`)}, failingExecutor(func(_ context.Context, command, _ string, _ time.Duration) (int, string, error) {
				switch command {
				case "deny":
					return 2, "denied", nil
				case "cancel":
					cancel()
					fallthrough
				case "timeout":
					return 0, "", context.DeadlineExceeded
				case "planning":
					return 0, "", ErrNotApplicable
				default:
					return 1, `{"tool_input":{"forged":true}}`, nil
				}
			}))
			got := r.Run(ctx, Event{Name: "ChatStart"})
			if (got.Decision == "deny") != tc.denied || got.Canceled != tc.canceled || (got.Err != nil) != tc.failed || got.ToolInput != nil {
				t.Fatalf("unexpected hook result: %+v", got)
			}
		})
	}
}

func TestExhaustedBudgetOnlyFailsWhenMatchingWorkRemains(t *testing.T) {
	exec := &hookExec{}
	r := New([]json.RawMessage{json.RawMessage(`{"hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[{"command":"deny"}]}]}}`)}, exec)
	deadline := time.Now().Add(-time.Second)
	if result := r.run(t.Context(), Event{Name: "PreToolUse", ToolName: "Read"}, deadline); result.Err != nil {
		t.Fatalf("unmatched hook blocked execution: %+v", result)
	}
	if result := r.run(t.Context(), Event{Name: "PreToolUse", ToolName: "Bash"}, deadline); result.Err == nil || len(exec.seen) != 0 {
		t.Fatalf("exhausted matching hook was skipped or executed: %+v", result)
	}
}
