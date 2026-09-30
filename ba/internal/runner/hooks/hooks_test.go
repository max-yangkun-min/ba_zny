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
