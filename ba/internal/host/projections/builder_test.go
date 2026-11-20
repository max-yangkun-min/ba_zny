package projections

import (
	"encoding/json"
	"math"
	"reflect"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

func testSequenceBuilder() *ProjectionBuilder {
	return NewProjectionBuilder(
		func(name string) string {
			if name == "Bash" {
				return "执行命令"
			}
			return name
		},
		func() func() int {
			n := 0
			return func() int { n++; return n }
		}(),
	)
}

func TestFailedTurnRestoresPersistedErrorText(t *testing.T) {
	entries := []map[string]any{{
		"id": "failed-turn", "kind": "message", "loop_name": "root",
		"message": map[string]any{"role": "assistant", "content": "半截回复", "_error": true},
	}}
	annotations := []map[string]any{{
		"kind": "turn_error",
		"data": map[string]any{"turn_id": "failed-turn", "error_message": "模型服务暂时不可用"},
	}}
	turns, err := NewBuilder(BuilderOptions{}).buildTurnsFromEntries(entries, annotations)
	if err != nil || len(turns) != 1 || turns[0].Status != StatusFailed || turns[0].ErrorMessage == nil || *turns[0].ErrorMessage != "模型服务暂时不可用" {
		t.Fatalf("failed turn=%#v err=%v", turns, err)
	}
	entries[0]["message"].(map[string]any)["_error_message"] = "沙盒运行环境暂时不可用"
	turns, err = NewBuilder(BuilderOptions{}).buildTurnsFromEntries(entries)
	if err != nil || len(turns) != 1 || turns[0].ErrorMessage == nil || *turns[0].ErrorMessage != "沙盒运行环境暂时不可用" {
		t.Fatalf("direct failed turn=%#v err=%v", turns, err)
	}
}

func TestProjectionBuilderPreservesPersistedSystemMessages(t *testing.T) {
	turns, err := NewBuilder(BuilderOptions{}).ProjectHistory(HistoryInput{Entries: []map[string]any{{
		"kind": "message", "id": "stop-1", "timestamp": "2026-09-05T10:00:00Z",
		"message": map[string]any{"role": "system", "content": "会话因执行超时而停止"},
	}}})
	if err != nil || len(turns) != 1 {
		t.Fatalf("system history turns=%#v err=%v", turns, err)
	}
	if turns[0].Role != RoleSystem || turns[0].Status != StatusCompleted || turns[0].Blocks[0].Content != "会话因执行超时而停止" {
		t.Fatalf("system message was not preserved: %#v", turns[0])
	}
}

func TestProjectionBuilderHistoryReconstructsToolResultAndMemory(t *testing.T) {
	b := testSequenceBuilder()
	store := []map[string]any{
		{"id": "memory", "kind": "memory_inject", "loop_name": "root", "data": map[string]any{
			"turn_id": "assistant-1", "memory_refs": []any{map[string]any{"id": 7, "content_preview": "记住", "skill_name": "finance"}},
		}},
		{"id": "assistant-1", "kind": "message", "loop_name": "root", "timestamp": "2026-09-05T10:00:00+00:00", "message": map[string]any{
			"role": "assistant", "content": "结果", "_model": "gpt-test", "tool_calls": []any{map[string]any{
				"id": "call-1", "function": map[string]any{"name": "Bash", "arguments": `{"cmd":"ls"}`},
			}},
		}},
		{"id": "tool-1", "kind": "message", "loop_name": "root", "message": map[string]any{
			"role": "tool", "tool_call_id": "call-1", "content": `{"ok":true}`, "_duration_ms": 12.8,
		}},
	}
	turns, err := b.ProjectHistory(HistoryInput{Entries: store})
	if err != nil || len(turns) != 1 {
		t.Fatalf("history rebuild=%#v err=%v", turns, err)
	}
	turn := turns[0]
	if turn.TurnID != "assistant-1" || len(turn.MemoryRefs) != 1 || turn.MemoryRefs[0].ID != 7 {
		t.Fatalf("memory refs not attached: %#v", turn)
	}
	if len(turn.ToolCalls) != 1 || turn.ToolCalls[0].Status != ToolDone || turn.ToolCalls[0].DurationMS == nil || *turn.ToolCalls[0].DurationMS != 12 {
		t.Fatalf("tool result not reconstructed: %#v", turn.ToolCalls)
	}
	if len(turn.Blocks) != 3 || turn.Blocks[2].Type != ContentToolResult {
		t.Fatalf("tool result block missing: %#v", turn.Blocks)
	}
}

func TestProjectionBuilderHistoryStructFallbackHonorsBranchTip(t *testing.T) {
	store := HistoryInput{Entries: []map[string]any{
		{"id": "root", "kind": "message", "message": map[string]any{"role": "user", "content": "根"}},
		{"id": "child", "parent_id": "root", "kind": "message", "message": map[string]any{"role": "assistant", "content": "子"}},
		{"id": "other", "parent_id": "root", "kind": "message", "message": map[string]any{"role": "assistant", "content": "另"}},
	}}
	store.AllEntries = store.Entries
	store.Entries = store.Entries[:2]
	store.BranchSelected = true
	turns, err := NewBuilder(BuilderOptions{}).ProjectHistory(store)
	if err != nil || len(turns) != 2 || turns[1].TurnID != "child" {
		t.Fatalf("branch tip ignored turns=%#v err=%v", turns, err)
	}
}

func TestProjectionBuilderHistorySnapshotDerivesActiveBranch(t *testing.T) {
	activateBranch := false
	history := sessions.History{Entries: []sessions.Entry{
		{Kind: "session_header", ID: "session"},
		{Kind: "message", ID: "root", Message: json.RawMessage(`{"role":"user","content":"root"}`)},
		{Kind: "message", ID: "abandoned", ParentID: "root", Message: json.RawMessage(`{"role":"assistant","content":"old"}`)},
		{Kind: "rewind_marker", TargetID: "root"},
		{Kind: "message", ID: "active", ParentID: "root", Message: json.RawMessage(`{"role":"assistant","content":"new"}`)},
		{Kind: "message", ID: "inactive", ParentID: "root", ActivateBranch: &activateBranch, Message: json.RawMessage(`{"role":"assistant","content":"not active"}`)},
	}}

	turns, err := NewBuilder(BuilderOptions{}).ProjectHistory(historyFixtureInput(t, history, nil))
	if err != nil {
		t.Fatalf("history rebuild err=%v", err)
	}
	ids := make([]string, 0, len(turns))
	for _, turn := range turns {
		ids = append(ids, turn.TurnID)
	}
	if want := []string{"root", "active"}; !reflect.DeepEqual(ids, want) {
		t.Fatalf("derived active branch ids=%v want=%v", ids, want)
	}
}

func TestProjectionBuilderHistorySnapshotRewindToEmptyBranch(t *testing.T) {
	activateBranch := false
	history := sessions.History{Entries: []sessions.Entry{
		{Kind: "message", ID: "root", Message: json.RawMessage(`{"role":"user","content":"root"}`)},
		{Kind: "rewind_marker"},
		{Kind: "message", ID: "inactive", ParentID: "root", ActivateBranch: &activateBranch, Message: json.RawMessage(`{"role":"assistant","content":"not active"}`)},
	}}
	turns, err := NewBuilder(BuilderOptions{}).ProjectHistory(historyFixtureInput(t, history, nil))
	if err != nil {
		t.Fatalf("history rebuild err=%v", err)
	}
	if len(turns) != 0 {
		t.Fatalf("rewind to empty branch projected turns=%#v", turns)
	}
}

func TestProjectionBuilderRejectsNonFiniteTimingAnnotation(t *testing.T) {
	store := HistoryInput{
		Entries: []map[string]any{{
			"id": "assistant-1", "kind": "message",
			"message": map[string]any{"role": "assistant", "content": "ok"},
		}},
		Annotations: []map[string]any{{
			"kind": "turn_timing",
			"data": map[string]any{"turn_id": "assistant-1", "first_token_delivery_ms": math.NaN()},
		}},
	}
	turns, err := NewBuilder(BuilderOptions{}).ProjectHistory(store)
	if err != nil || len(turns) != 1 {
		t.Fatalf("history=%#v err=%v", turns, err)
	}
	if turns[0].FirstTokenDeliveryMS != nil {
		t.Fatalf("non-finite timing should be ignored: %#v", turns[0].FirstTokenDeliveryMS)
	}
	if _, err := json.Marshal(turns); err != nil {
		t.Fatalf("projection must remain serializable: %v", err)
	}
}

func TestProjectionBuilderBackgroundWakeHistoryMarker(t *testing.T) {
	store := HistoryInput{Entries: []map[string]any{{
		"id": "wake-1", "kind": "message", "loop_name": "root", "timestamp": "2026-09-30T00:00:00Z",
		"message": map[string]any{"role": "user", "content": "<system-notification>done</system-notification>",
			"_start_reason": "background-completion"},
	}}}
	turns, err := NewBuilder(BuilderOptions{}).ProjectHistory(store)
	if err != nil || len(turns) != 1 {
		t.Fatalf("history=%#v err=%v", turns, err)
	}
	found := false
	for _, block := range turns[0].Blocks {
		if block.Type != ContentSystemNotification {
			continue
		}
		content, _ := block.Content.(map[string]any)
		found = content["notification_type"] == "bg:wakeup"
	}
	if !found {
		t.Fatalf("wakeup block missing: %#v", turns[0].Blocks)
	}
}

func TestProjectionBuilderHistoryRunTimingAnnotation(t *testing.T) {
	store := HistoryInput{
		Entries: []map[string]any{{
			"id": "a1", "kind": "message", "loop_name": "root", "timestamp": "2026-09-05T10:00:00+00:00",
			"message": map[string]any{"role": "assistant", "content": "", "tool_calls": []any{map[string]any{
				"id": "call-fork", "function": map[string]any{"name": "Agent", "arguments": "{}"},
			}}},
		}},
		Annotations: []map[string]any{
			{"kind": "run_timing", "loop_name": "agent:child", "data": map[string]any{
				"run_id": "run-1", "scope": "subagent", "parent_fork_tool_call_id": "call-fork",
				"started_at": "2026-09-05T10:00:01+00:00", "duration_ms": json.Number("250"), "status": "completed",
			}},
			{"kind": "run_timing", "loop_name": "root", "data": map[string]any{
				"run_id": "chat-1", "scope": "chat", "parent_fork_tool_call_id": "call-fork",
				"duration_ms": 99, "status": "completed",
			}},
		},
	}
	turns, err := NewBuilder(BuilderOptions{}).ProjectHistory(store)
	if err != nil || len(turns) != 1 {
		t.Fatalf("history=%#v err=%v", turns, err)
	}
	runs := turns[0].ToolCalls[0].SubagentRuns
	if len(runs) != 1 {
		t.Fatalf("runs=%#v", runs)
	}
	if runs[0].RunID != "run-1" || runs[0].LoopID != "agent:child" || runs[0].DurationMS == nil || *runs[0].DurationMS != 250 {
		t.Fatalf("run=%#v", runs[0])
	}
}

func TestBackgroundWakeHistoryNotice(t *testing.T) {
	for _, reason := range []string{"user", "background", "background-completion"} {
		t.Run(reason, func(t *testing.T) {
			turns, err := NewBuilder(BuilderOptions{}).ProjectHistory(HistoryInput{Entries: []map[string]any{{
				"id": "wake", "kind": "message", "loop_name": "root",
				"message": map[string]any{"role": "user", "content": "<system-notification>任务已结束</system-notification>", "_start_reason": reason},
			}}})
			if err != nil || len(turns) != 1 {
				t.Fatalf("turns=%+v err=%v", turns, err)
			}
			want := 1
			if reason == "background-completion" {
				want = 2
			}
			if len(turns[0].Blocks) != want {
				t.Fatalf("blocks=%+v", turns[0].Blocks)
			}
			if want == 2 && (turns[0].Blocks[1].Type != ContentSystemNotification || !reflect.DeepEqual(turns[0].Blocks[1].Content, map[string]any{"notification_type": "bg:wakeup"})) {
				t.Fatalf("notice=%+v", turns[0].Blocks[1])
			}
		})
	}
}

func (b *ProjectionBuilder) buildTurnsFromEntries(entries []map[string]any, detachedAnnotations ...[]map[string]any) ([]TurnProjection, error) {
	reducer := NewHistoryReducer(b)
	var annotations []map[string]any
	if len(detachedAnnotations) > 0 {
		annotations = detachedAnnotations[0]
	}
	if err := reducer.Append(entries, annotations); err != nil {
		return nil, err
	}
	return reducer.Turns(), nil
}
