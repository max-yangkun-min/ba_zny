package projections

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

func sessionEntry(t *testing.T, raw string) sessions.Entry {
	t.Helper()
	var entry sessions.Entry
	if err := json.Unmarshal([]byte(raw), &entry); err != nil {
		t.Fatalf("decode session entry: %v", err)
	}
	return entry
}

func TestCompactionSummaryAndTurnNormalization(t *testing.T) {
	preview := CompactionSummaryPreview("<compaction-summary>\n第一行\n\n第二行\n</compaction-summary>", 200)
	if preview == nil || *preview != "第一行 第二行" {
		t.Fatalf("preview=%v", preview)
	}
	turn, err := BuildCompactionTurn(CompactionTurnOptions{
		Sequence:      3,
		CompactionID:  "cmp-1",
		LoopID:        "root",
		Status:        StatusCompleted,
		Content:       "<compaction-summary>summary</compaction-summary>",
		ArchivedFiles: []any{map[string]any{"relative_path": "a"}, "invalid"},
		TokensBefore:  json.Number("100"),
		TokensAfter:   json.Number("40"),
		Trigger:       "auto",
	})
	if err != nil {
		t.Fatal(err)
	}
	if turn.ID != "compaction:cmp-1" || turn.ArchivedCount == nil || *turn.ArchivedCount != 2 || turn.SavedRatio == nil || *turn.SavedRatio != .6 {
		t.Fatalf("turn=%+v", turn)
	}
	if turn.SummaryPreview == nil || *turn.SummaryPreview != "summary" {
		t.Fatalf("summary=%v", turn.SummaryPreview)
	}
	if turn.StartedAt != nil {
		t.Fatalf("unexpected timestamp=%v", turn.StartedAt)
	}
}

func TestCompactionTrackerPreservesFailureAcrossEnd(t *testing.T) {
	tracker := NewCompactionTracker()
	now := time.Date(2026, 9, 4, 1, 2, 3, 0, time.UTC)
	if _, err := tracker.Project("compaction:start", "root", now, map[string]any{"compaction_id": "cmp", "tokens_before": 100}, 1); err != nil {
		t.Fatal(err)
	}
	if _, err := tracker.Project("compaction:error", "root", now, map[string]any{"compaction_id": "cmp", "reason": "摘要失败", "fallback_applied": true}, 2); err != nil {
		t.Fatal(err)
	}
	turn, err := tracker.Project("compaction:end", "root", now, map[string]any{"compaction_id": "cmp", "tokens_after": 40}, 3)
	if err != nil || turn == nil {
		t.Fatalf("turn=%v err=%v", turn, err)
	}
	if turn.Status != StatusFailed || turn.FailureReason == nil || *turn.FailureReason != "摘要失败" || turn.TokensAfter == nil || *turn.TokensAfter != 40 {
		t.Fatalf("failed end=%+v", turn)
	}
}

func TestChildPauseUpdatesBothSidesAndClearsByID(t *testing.T) {
	parent := &TurnProjection{ID: "parent", TurnID: "parent", LoopID: "root", Role: RoleAssistant, Status: StatusCompleted, Blocks: []ContentBlock{}, ToolCalls: []ToolCallProjection{}}
	child := &TurnProjection{ID: "child", TurnID: "child", LoopID: "agent:child", Role: RoleAssistant, Status: StatusCompleted, Blocks: []ContentBlock{}, ToolCalls: []ToolCallProjection{}}
	pending := PendingChildPauseMap{}
	ApplyChildPause(parent, child, "root", "fork-1", map[string]any{
		"name":         "builtin:AskUserQuestion",
		"tool_call_id": "ask-1",
		"arguments":    map[string]any{"questions": []any{map[string]any{"question": "确认？"}}},
		"source_loop":  map[string]any{"name": "agent:child", "description": "检查"},
	}, func(name string) string { return name }, pending)
	if parent.ToolCalls[0].Status != ToolAwaitingAnswer || parent.ToolCalls[0].PendingQuestionRef == nil || child.ToolCalls[0].Status != ToolAwaitingAnswer {
		t.Fatalf("parent=%+v child=%+v", parent.ToolCalls, child.ToolCalls)
	}
	if !strings.Contains(child.ToolCalls[0].Result.(string), `"loop_name": "agent:child"`) {
		t.Fatalf("child result=%v", child.ToolCalls[0].Result)
	}
	ClearChildPause("ask-1", pending, func(loop string) any {
		if loop == "root" {
			return parent
		}
		return nil
	}, func(loop string) any {
		if loop == "agent:child" {
			return child
		}
		return nil
	})
	if len(pending) != 0 || parent.ToolCalls[0].Status != ToolDone || child.ToolCalls[0].Status != ToolDone {
		t.Fatalf("cleared pending=%v parent=%+v child=%+v", pending, parent.ToolCalls, child.ToolCalls)
	}
}

func TestChildPauseKeepsModelCallAndRestoresJSONAfterAnswer(t *testing.T) {
	const original = `{"questions":[{"question":"订单编号是什么？","options":[{"label":"确认"}]}]}`
	parent := &TurnProjection{LoopID: "root", ToolCalls: []ToolCallProjection{}, Blocks: []ContentBlock{}}
	child := &TurnProjection{
		LoopID:    "agent:child",
		ToolCalls: []ToolCallProjection{{ID: "ask-1", ToolName: "AskUserQuestion", DisplayName: "向用户提问", Arguments: original, Status: ToolDone}},
		Blocks: []ContentBlock{
			pauseNewToolBlock(ContentToolUse, original, "ask-1", "AskUserQuestion", "向用户提问"),
			pauseNewToolBlock(ContentToolResult, original, "ask-1", "AskUserQuestion", "向用户提问"),
		},
	}
	pending := PendingChildPauseMap{}
	ApplyChildPause(parent, child, "root", "fork-1", map[string]any{
		"name": "builtin:AskUserQuestion", "tool_call_id": "ask-1",
		"arguments":   map[string]any{"questions": []any{map[string]any{"question": "暂停数据不应覆盖模型参数"}}},
		"source_loop": map[string]any{"name": "agent:child", "description": "检查订单"},
	}, func(name string) string { return "解析:" + name }, pending)
	call := child.ToolCalls[0]
	if call.ToolName != "AskUserQuestion" || call.DisplayName != "向用户提问" || call.Status != ToolAwaitingAnswer {
		t.Fatalf("paused call=%+v", call)
	}
	if call.Arguments != `{"questions": [{"question": "订单编号是什么？", "options": [{"label": "确认"}]}]}` {
		t.Fatalf("paused arguments=%q", call.Arguments)
	}
	if child.Blocks[0].Content != call.Arguments || *child.Blocks[0].ToolName != call.ToolName || *child.Blocks[0].DisplayName != call.DisplayName {
		t.Fatalf("paused tool_use=%+v", child.Blocks[0])
	}
	ClearChildPause("ask-1", pending, func(string) any { return parent }, func(string) any { return child })
	if parent.ToolCalls[0].Status != ToolDone || child.ToolCalls[0].Status != ToolDone || child.ToolCalls[0].Result != nil {
		t.Fatalf("answered parent=%+v child=%+v", parent.ToolCalls, child.ToolCalls)
	}
	if child.ToolCalls[0].Arguments != original || child.Blocks[0].Content != original {
		t.Fatalf("answered arguments=%q tool_use=%v", child.ToolCalls[0].Arguments, child.Blocks[0].Content)
	}
	if child.Blocks[1].Content != `{"questions":[{"question":"暂停数据不应覆盖模型参数"}],"source_loop":{"loop_name":"agent:child","description":"检查订单"}}` {
		t.Fatalf("answered tool_result=%v", child.Blocks[1].Content)
	}
}

func TestRootAskPauseCompletesTurnAndRestoresJSONAfterAnswer(t *testing.T) {
	b := NewBuilder(BuilderOptions{})
	at := time.Date(2026, 9, 24, 0, 0, 0, 0, time.UTC)
	b.OnEvent(testEvent("loop:turn", at, map[string]any{"loop_name": "root", "turn_id": "root-1"}))
	b.OnEvent(testEvent("llm:response:done", at, map[string]any{
		"loop_name": "root",
		"tool_calls": []any{map[string]any{"id": "ask-1", "function": map[string]any{
			"name": "AskUserQuestion", "arguments": `{"questions":[{"question":"确认？"}]}`,
		}}},
	}))
	paused := b.OnEvent(testEvent("chat:end", at, map[string]any{
		"loop_name": "root", "status": "paused", "pause_tool_data": map[string]any{
			"name": "builtin:AskUserQuestion", "tool_call_id": "ask-1",
			"arguments": map[string]any{"questions": []any{map[string]any{"question": "确认？"}}},
		},
	}))
	turn, ok := paused.(TurnProjection)
	if !ok || turn.Status != StatusCompleted || turn.ToolCalls[0].Status != ToolAwaitingAnswer || turn.ToolCalls[0].ToolName != "AskUserQuestion" || turn.ToolCalls[0].Arguments != `{"questions": [{"question": "确认？"}]}` {
		t.Fatalf("root pause=%#v", paused)
	}
	b.OnEvent(testEvent("loop:ask_user_answer", at, map[string]any{"loop_name": "root", "tool_call_id": "ask-1"}))
	latest := b.LatestTurns["root"]
	if latest == nil || latest.ToolCalls[0].Status != ToolDone || latest.ToolCalls[0].Arguments != `{"questions":[{"question":"确认？"}]}` {
		t.Fatalf("root answer=%#v", latest)
	}
}

func TestRunnerRunEndPauseMatchesHistoryFields(t *testing.T) {
	at := time.Date(2026, 9, 24, 0, 0, 0, 0, time.UTC)
	pause := map[string]any{"name": "builtin:AskUserQuestion", "tool_call_id": "ask-1",
		"arguments": map[string]any{"questions": []any{map[string]any{"question": "确认？"}}}}
	call := map[string]any{"id": "ask-1", "function": map[string]any{"name": "AskUserQuestion", "arguments": `{"questions":[{"question":"确认？"}]}`}}
	live := NewBuilder(BuilderOptions{})
	live.OnEvent(testEvent("loop:turn", at, map[string]any{"loop_name": "root", "turn_id": "root-1"}))
	live.OnEvent(testEvent("llm:response:done", at, map[string]any{"loop_name": "root", "tool_calls": []any{call}}))
	live.OnEvent(testEvent("run_end", at, map[string]any{"loop_name": "root", "status": "waiting_for_input", "pause_tool_data": pause}))
	history, err := NewBuilder(BuilderOptions{}).FromHistory([]map[string]any{
		{"id": "root-1", "kind": "message", "loop_name": "root", "timestamp": at.Format("2006-01-02T15:04:05+00:00"),
			"message": map[string]any{"role": "assistant", "content": "", "tool_calls": []any{call}}},
		{"kind": "run_end", "loop_name": "root", "status": "waiting_for_input", "pause_tool_data": pause},
	})
	if err != nil || len(history) != 1 || live.LatestTurns["root"] == nil {
		t.Fatalf("live=%#v history=%#v err=%v", live.LatestTurns["root"], history, err)
	}
	liveWire, _ := json.Marshal(live.LatestTurns["root"])
	historyWire, _ := json.Marshal(history[0])
	var liveFields, historyFields map[string]any
	_ = json.Unmarshal(liveWire, &liveFields)
	_ = json.Unmarshal(historyWire, &historyFields)
	delete(liveFields, "sequence")
	delete(historyFields, "sequence")
	if !reflect.DeepEqual(liveFields, historyFields) {
		t.Fatalf("run_end pause fields differ: live=%s history=%s", liveWire, historyWire)
	}
}

func TestExitPlanModeHistoryKeepsConfirmationResult(t *testing.T) {
	call := map[string]any{"id": "exit-1", "function": map[string]any{"name": "ExitPlanMode", "arguments": "{}"}}
	result := `{"status":"awaiting_confirmation","plan":"title: 计划"}`
	turns, err := NewBuilder(BuilderOptions{}).FromHistory([]map[string]any{
		{"id": "assistant-1", "kind": "message", "loop_name": "root", "message": map[string]any{
			"role": "assistant", "content": "", "tool_calls": []any{call},
		}},
		{"id": "result-1", "kind": "message", "loop_name": "root", "message": map[string]any{
			"role": "tool", "tool_call_id": "exit-1", "name": "builtin:ExitPlanMode", "content": result,
		}},
		{"kind": "run_end", "loop_name": "root", "status": "waiting_for_input", "pause_tool_data": map[string]any{
			"name": "builtin:ExitPlanMode", "tool_call_id": "exit-1", "arguments": map[string]any{},
		}},
	})
	if err != nil || len(turns) != 1 || len(turns[0].ToolCalls) != 1 {
		t.Fatalf("plan history=%+v err=%v", turns, err)
	}
	tool := turns[0].ToolCalls[0]
	if tool.ToolName != "ExitPlanMode" || tool.Status != ToolDone || tool.Result != result {
		t.Fatalf("plan confirmation tool=%+v", tool)
	}
}

func TestRunnerPlanStatusLiveHistoryFieldsMatch(t *testing.T) {
	at := time.Date(2026, 9, 24, 0, 0, 0, 0, time.UTC)
	data := map[string]any{"plan_yaml": "steps: []\n", "statuses": map[string]any{"1": "done"},
		"trigger_tool": "builtin:Bash", "source_loop": "root"}
	entry := map[string]any{"id": "plan-1", "kind": "plan_status", "loop_name": "root", "data": data}
	live := NewBuilder(BuilderOptions{})
	result := live.OnEvent(testEvent("plan_status", at, entry))
	history, err := NewBuilder(BuilderOptions{}).FromHistory([]map[string]any{entry})
	if err != nil || len(history) != 1 {
		t.Fatalf("history=%+v err=%v", history, err)
	}
	liveWire, _ := json.Marshal(result)
	historyWire, _ := json.Marshal(history[0])
	var left, right map[string]any
	_ = json.Unmarshal(liveWire, &left)
	_ = json.Unmarshal(historyWire, &right)
	if !reflect.DeepEqual(left, right) {
		t.Fatalf("plan status fields differ: live=%s history=%s", liveWire, historyWire)
	}
}

func TestDurableAnswerPlanAndTasksMatchHistory(t *testing.T) {
	base := []map[string]any{
		{"id": "assistant", "kind": "message", "loop_name": "root", "message": map[string]any{
			"role": "assistant", "tool_calls": []any{map[string]any{"id": "ask-1", "function": map[string]any{"name": "AskUserQuestion", "arguments": `{}`}}},
		}},
		{"id": "pause", "kind": "run_end", "loop_name": "root", "status": "waiting_for_input",
			"pause_tool_data": map[string]any{"name": "AskUserQuestion", "tool_call_id": "ask-1", "arguments": map[string]any{"questions": []any{map[string]any{"question": "继续？"}}}}},
	}
	answer := map[string]any{"id": "answer", "kind": "ask_user_answer", "loop_name": "root", "timestamp": "2026-09-30T09:00:00.000000+00:00",
		"data": map[string]any{"tool_call_id": "ask-1", "answer": "继续"}}
	plan := map[string]any{"id": "plan", "kind": "plan_status", "loop_name": "root", "data": map[string]any{
		"plan_yaml": "title: P\nobjective: O\nsteps:\n- id: '1'\n  label: 处理\n  status: done\n  skill: demo\n  children:\n  - id: '1.1'\n    label: 复核\n    status: running\n", "statuses": map[string]any{"1": "done", "1.1": "running"}}}
	live := NewBuilder(BuilderOptions{})
	if err := live.Bootstrap(base[:1]); err != nil {
		t.Fatal(err)
	}
	pauseUpdate, err := live.OnRecordWithError(base[1])
	if err != nil {
		t.Fatal(err)
	}
	answerUpdate, err := live.OnRecordWithError(answer)
	if err != nil {
		t.Fatal(err)
	}
	planUpdate, err := live.OnRecordWithError(plan)
	if err != nil {
		t.Fatal(err)
	}
	history, historyEvents, err := NewBuilder(BuilderOptions{}).FromHistoryWithEvents(append(base, answer, plan))
	if err != nil {
		t.Fatal(err)
	}
	if len(pauseUpdate.Projections) != 1 || len(answerUpdate.Projections) != 2 || len(planUpdate.Projections) != 1 || len(planUpdate.UIEvents) != 1 {
		t.Fatalf("answer=%+v plan=%+v", answerUpdate, planUpdate)
	}
	pauseHistory, err := NewBuilder(BuilderOptions{}).FromHistory(base)
	if err != nil {
		t.Fatal(err)
	}
	leftPause, _ := json.Marshal(pauseUpdate.Projections[0])
	rightPause, _ := json.Marshal(pauseHistory[0])
	if string(leftPause) != string(rightPause) {
		t.Fatalf("pause live=%s\nhistory=%s", leftPause, rightPause)
	}
	answerMarker := answerUpdate.Projections[len(answerUpdate.Projections)-1]
	for _, pair := range [][2]any{{answerUpdate.Projections[0], history[0]}, {answerMarker, history[1]}, {planUpdate.Projections[0], history[2]}} {
		left, _ := json.Marshal(pair[0])
		right, _ := json.Marshal(pair[1])
		if string(left) != string(right) {
			t.Fatalf("live=%s\nhistory=%s", left, right)
		}
	}
	tasks := planUpdate.UIEvents[0]
	if tasks.Type != "task:updated" || len(historyEvents) != 1 || !reflect.DeepEqual(tasks, historyEvents[0]) {
		t.Fatalf("task event=%+v", tasks)
	}
	items, ok := tasks.Payload["tasks"].([]map[string]any)
	if !ok || len(items) != 2 || items[0]["id"] != "1" || items[0]["status"] != "done" || items[1]["id"] != "1.1" || items[1]["status"] != "in_progress" {
		t.Fatalf("task list=%#v", tasks.Payload["tasks"])
	}
}

func TestRawAnswerRecordClearsAwaitingAnswer(t *testing.T) {
	entries := []map[string]any{
		{"id": "a", "kind": "message", "loop_name": "root", "message": map[string]any{"role": "assistant", "tool_calls": []any{map[string]any{"id": "q", "function": map[string]any{"name": "AskUserQuestion", "arguments": `{}`}}}}},
		{"id": "pause", "kind": "run_end", "status": "waiting_for_input", "pause_tool_data": map[string]any{"name": "AskUserQuestion", "tool_call_id": "q"}},
	}
	b := NewBuilder(BuilderOptions{})
	if err := b.Bootstrap(entries); err != nil {
		t.Fatal(err)
	}
	if b.LatestTurns["root"].ToolCalls[0].Status != ToolAwaitingAnswer {
		t.Fatal("question was not paused")
	}
	answer := map[string]any{"kind": "ask_user_answer", "id": "answer", "loop_name": "root", "data": map[string]any{"tool_call_id": "q", "answer": "yes"}}
	if _, err := b.OnEventWithError(Event{Type: "ask_user_answer", Payload: answer}); err != nil {
		t.Fatal(err)
	}
	if b.LatestTurns["root"].ToolCalls[0].Status == ToolAwaitingAnswer {
		t.Fatal("raw answer did not clear awaiting_answer")
	}
}

func TestDurableCompactionRecordsMatchHistory(t *testing.T) {
	for _, entry := range []map[string]any{
		{"id": "compact-1", "kind": "compaction", "loop_name": "root", "timestamp": "2026-09-30T10:00:00Z",
			"message": map[string]any{"role": "user", "content": "<compaction-summary>摘要</compaction-summary>"},
			"data":    map[string]any{"compaction_id": "c1", "tokens_before": 100, "tokens_after": 40, "trigger": "manual", "started_at": "2026-09-30T09:59:00+00:00"}},
		{"id": "compact-2", "kind": "compaction", "loop_name": "root",
			"data": map[string]any{"compaction_id": "c2", "status": "failed", "reason": "模型不可用", "trigger": "manual"}},
		{"id": "compact-3", "kind": "compaction", "loop_name": "root",
			"message": map[string]any{"role": "user", "content": "<compaction-summary>截断恢复</compaction-summary>"},
			"data":    map[string]any{"compaction_id": "c3", "fallback_applied": true, "fallback_reason": "连续失败"}},
		{"id": "archive-4", "kind": "tool_result_archive", "loop_name": "root",
			"data": map[string]any{"compaction_id": "c4", "archived_files": []any{map[string]any{"relative_path": "a"}}}},
		{"id": "fold-5", "kind": "tool_result_archive", "loop_name": "root",
			"data": map[string]any{"compaction_id": "c5", "strategy": "tool_result_collapse", "summary": "<compaction-summary>已折叠 4 个历史工具结果。</compaction-summary>", "archived_count": 4, "archived_files": []any{}}},
	} {
		kind := entry["id"].(string)
		t.Run(kind, func(t *testing.T) {
			builder := NewBuilder(BuilderOptions{})
			if kind == "compact-1" {
				builder.OnEvent(Event{Type: "compaction:start", Payload: map[string]any{"compaction_id": "c1", "trigger": "manual"}})
			}
			live, err := builder.OnRecordWithError(entry)
			if err != nil || len(live.Projections) != 1 {
				t.Fatalf("live=%+v err=%v", live, err)
			}
			history, err := NewBuilder(BuilderOptions{}).FromHistory([]map[string]any{entry})
			if err != nil || len(history) != 1 {
				t.Fatalf("history=%+v err=%v", history, err)
			}
			left, _ := json.Marshal(live.Projections[0])
			right, _ := json.Marshal(history[0])
			if string(left) != string(right) {
				t.Fatalf("live=%s\nhistory=%s", left, right)
			}
			if kind == "fold-5" && !strings.Contains(string(left), "已折叠 4 个历史工具结果") {
				t.Fatalf("fold summary lost: %s", left)
			}
		})
	}
}

func TestDurableWorkspaceChangeMatchesHistory(t *testing.T) {
	entry := map[string]any{"id": "workspace-1", "kind": "workspace_change", "loop_name": "root", "data": map[string]any{"from": "/old", "to": "/new"}}
	live, err := NewBuilder(BuilderOptions{}).OnRecordWithError(entry)
	if err != nil || len(live.Projections) != 1 {
		t.Fatalf("live=%+v err=%v", live, err)
	}
	history, err := NewBuilder(BuilderOptions{}).FromHistory([]map[string]any{entry})
	if err != nil || len(history) != 1 {
		t.Fatalf("history=%+v err=%v", history, err)
	}
	left, _ := json.Marshal(live.Projections[0])
	right, _ := json.Marshal(history[0])
	if string(left) != string(right) {
		t.Fatalf("live=%s\nhistory=%s", left, right)
	}
}

func TestDurableChildLifecycleAndTimingMatchHistory(t *testing.T) {
	start := map[string]any{"kind": "loop_started", "loop_name": "agent:child", "run_id": "chat-1",
		"loop_spec": map[string]any{"child_run_id": "child-1", "parent_tool_call_id": "fork-1",
			"description": "检查", "prompt": "检查订单", "started_at": "2026-09-30T09:00:00Z"}}
	end := map[string]any{"kind": "loop_ended", "loop_name": "agent:child", "run_id": "chat-1",
		"child_run_id": "child-1", "parent_fork_tool_call_id": "fork-1", "description": "检查",
		"run_started_at": "2026-09-30T09:00:00Z", "run_duration_ms": 230, "run_status": "completed", "is_error": false}
	message := map[string]any{"id": "root-1", "kind": "message", "loop_name": "root", "message": map[string]any{
		"role": "assistant", "content": "", "tool_calls": []any{map[string]any{
			"id": "fork-1", "function": map[string]any{"name": "Agent", "arguments": "{}"},
		}},
	}}
	timing := map[string]any{"kind": "run_timing", "loop_name": "agent:child", "data": map[string]any{
		"run_id": "child-1", "scope": "subagent", "parent_fork_tool_call_id": "fork-1",
		"started_at": "2026-09-30T09:00:00Z", "duration_ms": 230, "status": "completed",
	}}
	live := NewBuilder(BuilderOptions{})
	if err := live.Bootstrap([]map[string]any{message}); err != nil {
		t.Fatal(err)
	}
	started, err := live.OnRecordWithError(start)
	if err != nil || len(started.Projections) != 1 {
		t.Fatalf("start=%+v err=%v", started, err)
	}
	ended, err := live.OnRecordWithError(end)
	if err != nil || len(ended.Projections) != 1 {
		t.Fatalf("end=%+v err=%v", ended, err)
	}
	if _, err := live.OnRecordWithError(timing); err != nil {
		t.Fatal(err)
	}
	history, err := NewBuilder(BuilderOptions{}).FromHistory([]map[string]any{message, start, end, timing})
	if err != nil || len(history) != 3 {
		t.Fatalf("history=%+v err=%v", history, err)
	}
	for _, pair := range [][2]any{{started.Projections[0], history[1]}, {ended.Projections[0], history[2]}, {live.LatestTurns["root"], history[0]}} {
		left, _ := json.Marshal(pair[0])
		right, _ := json.Marshal(pair[1])
		if string(left) != string(right) {
			t.Fatalf("child live=%s\nhistory=%s", left, right)
		}
	}
}

func TestDurableChildPauseAndResumeMatchHistory(t *testing.T) {
	base := []map[string]any{
		{"id": "parent-1", "kind": "message", "loop_name": "root", "message": map[string]any{
			"role": "assistant", "tool_calls": []any{map[string]any{
				"id": "fork-1", "function": map[string]any{"name": "Agent", "arguments": "{}"},
			}},
		}},
		{"id": "child-1", "kind": "message", "loop_name": "agent:child", "message": map[string]any{
			"role": "assistant", "_parent_fork_tool_call_id": "fork-1", "tool_calls": []any{map[string]any{
				"id": "ask-1", "function": map[string]any{"name": "AskUserQuestion", "arguments": "{}"},
			}},
		}},
	}
	pause := map[string]any{"id": "pause-1", "kind": "child_pause", "loop_name": "root", "data": map[string]any{
		"child_loop_name": "agent:child", "child_pause_tool_call_id": "ask-1", "parent_fork_tool_call_id": "fork-1",
		"pause_tool_data": map[string]any{"name": "AskUserQuestion", "tool_call_id": "ask-1",
			"arguments":   map[string]any{"questions": []any{map[string]any{"question": "确认？"}}},
			"source_loop": map[string]any{"name": "agent:child", "description": "检查"}},
	}}
	answer := map[string]any{"id": "answer-1", "kind": "ask_user_answer", "loop_name": "agent:child",
		"data": map[string]any{"tool_call_id": "ask-1", "answer": "是"}}
	timing := map[string]any{"kind": "run_timing", "loop_name": "agent:child", "data": map[string]any{
		"run_id": "child-run-1", "scope": "subagent", "parent_fork_tool_call_id": "fork-1",
		"started_at": "2026-09-30T09:00:00Z", "duration_ms": 140, "status": "paused",
	}}
	live := NewBuilder(BuilderOptions{})
	if err := live.Bootstrap(base); err != nil {
		t.Fatal(err)
	}
	for _, stage := range []struct {
		name   string
		record map[string]any
		all    []map[string]any
	}{
		{"paused", pause, append(append([]map[string]any{}, base...), pause)},
		{"paused_timing", timing, append(append([]map[string]any{}, base...), pause, timing)},
		{"answered", answer, append(append([]map[string]any{}, base...), pause, timing, answer)},
	} {
		if _, err := live.OnRecordWithError(stage.record); err != nil {
			t.Fatal(err)
		}
		history, err := NewBuilder(BuilderOptions{}).FromHistory(stage.all)
		if err != nil {
			t.Fatal(err)
		}
		for _, loop := range []string{"root", "agent:child"} {
			wantID := "parent-1"
			if loop == "agent:child" {
				wantID = "child-1"
			}
			var historical *TurnProjection
			for i := range history {
				if history[i].ID == wantID {
					historical = &history[i]
				}
			}
			current := live.LatestTurns[loop]
			if historical == nil || current == nil {
				t.Fatalf("%s %s current=%+v history=%+v", stage.name, loop, current, history)
			}
			left, _ := json.Marshal(current)
			right, _ := json.Marshal(historical)
			if string(left) != string(right) {
				t.Fatalf("%s %s live=%s\nhistory=%s", stage.name, loop, left, right)
			}
		}
	}
}

func TestDurableWorkflowEndAndBackgroundCompletionEventsMatchHistory(t *testing.T) {
	for _, record := range []map[string]any{
		{"kind": "workflow_run_ended", "loop_name": "root", "data": map[string]any{
			"workflow_run_id": "go-1", "status": "done"}},
		{"id": "bg-1", "kind": "message", "loop_name": "root", "message": map[string]any{
			"role": "user", "content": "任务完成", "_start_reason": "background-completion"},
			"background_tasks": []any{map[string]any{"task_id": "task-1", "status": "succeeded", "output_preview": []any{"ok"}}}},
	} {
		live, err := NewBuilder(BuilderOptions{}).OnRecordWithError(record)
		if err != nil || len(live.UIEvents) != 1 {
			t.Fatalf("live=%+v err=%v", live, err)
		}
		_, historical, err := NewBuilder(BuilderOptions{}).FromHistoryWithEvents([]map[string]any{record})
		if err != nil || len(historical) != 1 {
			t.Fatalf("history=%+v err=%v", historical, err)
		}
		left, _ := json.Marshal(live.UIEvents[0])
		right, _ := json.Marshal(historical[0])
		if string(left) != string(right) {
			t.Fatalf("live=%s\nhistory=%s", left, right)
		}
	}
}

func TestBatchedBackgroundWakeKeepsPerTaskNotifications(t *testing.T) {
	record := map[string]any{"id": "wake", "kind": "message", "loop_name": "root", "message": map[string]any{
		"role": "user", "_start_reason": "background-completion"},
		"background_tasks": []any{
			map[string]any{"task_id": "one", "command": "date", "description": "time", "status": "succeeded"},
			map[string]any{"task_id": "two", "command": "false", "description": "check", "status": "failed"},
		},
	}
	live, err := NewBuilder(BuilderOptions{}).OnRecordWithError(record)
	if err != nil || len(live.UIEvents) != 2 {
		t.Fatalf("live=%+v err=%v", live, err)
	}
	_, historical, err := NewBuilder(BuilderOptions{}).FromHistoryWithEvents([]map[string]any{record})
	if err != nil || len(historical) != 2 {
		t.Fatalf("history=%+v err=%v", historical, err)
	}
	for i := range live.UIEvents {
		left, _ := json.Marshal(live.UIEvents[i])
		right, _ := json.Marshal(historical[i])
		if string(left) != string(right) || live.UIEvents[i].Payload["count"] != 1 {
			t.Fatalf("task %d live=%s history=%s", i, left, right)
		}
	}
}

func TestHistoricalRuntimeFactsFollowSelectedBranch(t *testing.T) {
	store := sessions.History{Entries: []sessions.Entry{
		sessionEntry(t, `{"id":"base","kind":"message","loop_name":"root","message":{"role":"user","content":"start"}}`),
		sessionEntry(t, `{"id":"good","parent_id":"base","kind":"message","loop_name":"root","message":{"role":"assistant","content":"selected"}}`),
		sessionEntry(t, `{"id":"bad","parent_id":"base","kind":"message","loop_name":"root","message":{"role":"assistant","content":"abandoned"}}`),
		sessionEntry(t, `{"kind":"rewind_marker","target_id":"good"}`),
		sessionEntry(t, `{"kind":"workflow_run_ended","parent_tip":"good","loop_name":"root","data":{"workflow_run_id":"go-good","status":"done"}}`),
		sessionEntry(t, `{"kind":"workflow_run_ended","parent_tip":"bad","loop_name":"root","data":{"workflow_run_id":"go-bad","status":"done"}}`),
		sessionEntry(t, `{"kind":"loop_started","loop_name":"agent:good","loop_spec":{"child_run_id":"child-good","parent_tip":"good","description":"selected"}}`),
		sessionEntry(t, `{"kind":"loop_started","loop_name":"agent:bad","loop_spec":{"child_run_id":"child-bad","parent_tip":"bad","description":"abandoned"}}`),
	}}
	turns, events, err := NewBuilder(BuilderOptions{}).FromHistoryWithEvents(store)
	if err != nil || len(events) != 1 || events[0].Payload["workflow_run_id"] != "go-good" {
		t.Fatalf("selected events=%+v err=%v", events, err)
	}
	for _, turn := range turns {
		if turn.LoopID == "agent:bad" || turn.ID == "bad" {
			t.Fatalf("abandoned branch leaked: %+v", turn)
		}
	}
	found := false
	for _, turn := range turns {
		found = found || turn.LoopID == "agent:good"
	}
	if !found {
		t.Fatalf("selected child start missing: %+v", turns)
	}
}

func TestRunnerCompactionLiveHistoryFieldsMatch(t *testing.T) {
	at := time.Date(2026, 9, 24, 0, 0, 0, 0, time.UTC)
	for _, scenario := range []struct {
		name    string
		events  []string
		message any
		data    map[string]any
	}{
		{"summary", []string{"compaction:start", "compaction:end"},
			map[string]any{"role": "user", "content": "<compaction-summary>任务摘要</compaction-summary>"},
			map[string]any{"tokens_before": 100, "tokens_after": 30, "archived_files": []any{}, "trigger": "auto"}},
		{"manual failure", []string{"compaction:start", "compaction:error"}, nil,
			map[string]any{"status": "failed", "reason": "摘要生成失败（第 1 次），稍后会自动重试",
				"fallback_applied": false, "trigger": "manual"}},
		{"fallback", []string{"compaction:start", "compaction:error", "compaction:end"},
			map[string]any{"role": "user", "content": "<compaction-summary>已截断早期历史</compaction-summary>"},
			map[string]any{"tokens_before": 100, "tokens_after": 30, "archived_files": []any{},
				"fallback_applied": true, "fallback_reason": "摘要连续 3 次生成失败",
				"reason": "摘要连续 3 次生成失败", "trigger": "forced_retry"}},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			data := map[string]any{"compaction_id": "cmp-1", "started_at": "2026-09-24T00:00:00.000000+00:00", "duration_ms": 35}
			for key, value := range scenario.data {
				data[key] = value
			}
			live := NewBuilder(BuilderOptions{})
			for _, event := range scenario.events {
				payload := map[string]any{"loop_name": "root"}
				for key, value := range data {
					payload[key] = value
				}
				if message, ok := scenario.message.(map[string]any); ok && event == "compaction:end" {
					payload["content"] = message["content"]
				}
				live.OnEvent(testEvent(event, at, payload))
			}
			history, err := NewBuilder(BuilderOptions{}).FromHistory([]map[string]any{{
				"id": "compact-cmp-1", "kind": "compaction", "loop_name": "root", "message": scenario.message, "data": data,
			}})
			if err != nil || len(history) != 1 {
				t.Fatalf("history=%#v err=%v", history, err)
			}
			current := live.TurnsByID["compaction:cmp-1"]
			if current == nil {
				t.Fatal("missing live compaction turn")
			}
			liveWire, _ := json.Marshal(current)
			historyWire, _ := json.Marshal(history[0])
			var liveFields, historyFields map[string]any
			_ = json.Unmarshal(liveWire, &liveFields)
			_ = json.Unmarshal(historyWire, &historyFields)
			delete(liveFields, "sequence")
			delete(historyFields, "sequence")
			if !reflect.DeepEqual(liveFields, historyFields) {
				t.Fatalf("compaction fields differ: live=%s history=%s", liveWire, historyWire)
			}
		})
	}
}

func TestChildAskPauseCompletesParentTurn(t *testing.T) {
	b := NewBuilder(BuilderOptions{})
	at := time.Date(2026, 9, 24, 0, 0, 0, 0, time.UTC)
	b.OnEvent(testEvent("loop:turn", at, map[string]any{"loop_name": "root", "turn_id": "root-1"}))
	b.OnEvent(testEvent("llm:response:done", at, map[string]any{
		"loop_name": "root", "tool_calls": []any{map[string]any{
			"id": "fork-1", "function": map[string]any{"name": "Agent", "arguments": `{}`},
		}},
	}))
	result := b.OnEvent(testEvent("chat:end", at, map[string]any{
		"loop_name": "root", "status": "paused", "pause_tool_data": map[string]any{
			"name": "builtin:AskUserQuestion", "tool_call_id": "ask-1", "parent_fork_tool_call_id": "fork-1",
			"source_loop": map[string]any{"name": "agent:child", "description": "检查订单"},
			"arguments":   map[string]any{"questions": []any{}},
		},
	}))
	turn, ok := result.(TurnProjection)
	if !ok || turn.Status != StatusCompleted || turn.ToolCalls[0].Status != ToolAwaitingAnswer {
		t.Fatalf("parent pause=%#v", result)
	}
}

func TestChildPausePreservesPythonJSONTextAndFloatForms(t *testing.T) {
	turn := &TurnProjection{ID: "child", TurnID: "child", LoopID: "agent:child", Role: RoleAssistant, Status: StatusStreaming, Blocks: []ContentBlock{}, ToolCalls: []ToolCallProjection{}}
	ApplyAskUserPauseToTurn(turn, map[string]any{
		"name":         "AskUserQuestion",
		"arguments":    map[string]any{"questions": []any{map[string]any{"question": "<订单>？", "score": float64(1)}}},
		"tool_call_id": "ask-html",
	}, "ask-html", "", "", nil)
	if len(turn.ToolCalls) != 1 {
		t.Fatalf("tool calls=%+v", turn.ToolCalls)
	}
	result, ok := turn.ToolCalls[0].Result.(string)
	if !ok || !strings.Contains(result, "<订单>？") || !strings.Contains(result, `"score": 1.0`) {
		t.Fatalf("result=%q", result)
	}
}

func TestAskUserResultEnrichmentPreservesPythonJSONSemantics(t *testing.T) {
	result := `{"b":1.0,"a":"<订单>","nested":{"z":1e2,"text":"保留"}}`
	got := MaybeEnrichAskUserResult("builtin:AskUserQuestion", result, map[string]string{
		"loop_name":   "agent:child",
		"description": "检查 <订单>",
	})
	want := `{"b": 1.0, "a": "<订单>", "nested": {"z": 100.0, "text": "保留"}, "source_loop": {"loop_name": "agent:child", "description": "检查 <订单>"}}`
	if got != want {
		t.Fatalf("enriched result=%q want Python json.dumps output %q", got, want)
	}
}

func TestAskUserResultEnrichmentLeavesDescriptionlessSourceUnchanged(t *testing.T) {
	result := `{"questions":[{"question":"确认？"}]}`
	got := MaybeEnrichAskUserResult("builtin:AskUserQuestion", result, map[string]string{
		"loop_name":   "agent:child",
		"description": "",
	})
	if got != result {
		t.Fatalf("descriptionless source enriched result=%q, want unchanged %q", got, result)
	}
}

func TestAskUserResultEnrichmentConvertsOverflowingExponent(t *testing.T) {
	result := `{"x":1e400,"underflow":1e-400}`
	got := MaybeEnrichAskUserResult("builtin:AskUserQuestion", result, map[string]string{
		"loop_name":   "agent:child",
		"description": "检查",
	})
	want := `{"x": Infinity, "underflow": 0.0, "source_loop": {"loop_name": "agent:child", "description": "检查"}}`
	if got != want {
		t.Fatalf("overflowing exponent result=%q want %q", got, want)
	}
}

func TestCompactionKeepsMutableLatestIndex(t *testing.T) {
	zero := time.Duration(0)
	b := NewBuilder(BuilderOptions{DeltaFlushInterval: &zero})
	at := time.Date(2026, 9, 5, 10, 0, 0, 0, time.UTC)
	b.OnEvent(Event{Type: "loop:turn", Timestamp: at, Payload: map[string]any{
		"loop_name": "root", "turn_id": "assistant-1",
	}})
	b.OnEvent(Event{Type: "chat:end", Timestamp: at, Payload: map[string]any{
		"loop_name": "root", "status": "completed",
	}})
	if got := b.LastTurnIDs["root"]; got != "assistant-1" {
		t.Fatalf("completed assistant index=%q", got)
	}
	b.OnEvent(Event{Type: "compaction:start", Timestamp: at, Payload: map[string]any{
		"loop_name": "root", "compaction_id": "cmp-1",
	}})
	b.OnEvent(Event{Type: "compaction:end", Timestamp: at, Payload: map[string]any{
		"loop_name": "root", "compaction_id": "cmp-1",
	}})
	if got := b.LastTurnIDs["root"]; got != "assistant-1" {
		t.Fatalf("live compaction changed mutable latest turn id=%q", got)
	}
	if latest := b.LatestTurns["root"]; latest == nil || latest.TurnID != "assistant-1" || latest.Kind == KindCompaction {
		t.Fatalf("live compaction changed mutable latest projection=%#v", latest)
	}
	if compaction := b.TurnsByID["compaction:cmp-1"]; compaction == nil || compaction.Kind != KindCompaction {
		t.Fatalf("live compaction missing historical projection=%#v", compaction)
	}
	patch, ok := b.OnEvent(Event{Type: "workspace:changed", Timestamp: at, Payload: map[string]any{
		"loop_name": "root", "tool_call_id": "workspace-1",
	}}).(PatchEnvelope)
	if !ok || patch.TurnID != "assistant-1" {
		t.Fatalf("workspace patch targeted %#v", patch)
	}
	if _, has := patch.Data["workspace_changed"].(map[string]any)["paths"]; has {
		t.Fatalf("workspace patch without paths gained paths: %#v", patch.Data)
	}
	withPaths, ok := b.OnEvent(Event{Type: "workspace:changed", Timestamp: at, Payload: map[string]any{
		"loop_name": "root", "tool_call_id": "workspace-2", "paths": []any{"docs/报告.md", "", 3},
	}}).(PatchEnvelope)
	if !ok {
		t.Fatalf("workspace patch with paths = %#v", withPaths)
	}
	if got := withPaths.Data["workspace_changed"].(map[string]any)["paths"]; !reflect.DeepEqual(got, []string{"docs/报告.md"}) {
		t.Fatalf("workspace patch paths = %#v", got)
	}
}

func TestSystemNotificationShape(t *testing.T) {
	detail := "run"
	turn := BuildSystemNotificationTurn(1, "n1", "root", "bg:started", "running", "任务", &detail, map[string]any{"task_id": "t1"})
	if turn.Role != RoleSystem || turn.Status != StatusCompleted || len(turn.Blocks) != 1 || turn.Blocks[0].Type != ContentSystemNotification {
		t.Fatalf("turn=%+v", turn)
	}
	content := turn.Blocks[0].Content.(map[string]any)
	if content["status"] != "running" || content["detail"] != detail {
		t.Fatalf("content=%#v", content)
	}
}

func TestBuilderRoutesSpecialEventsAndKeepsNaiveCompactionTimestamp(t *testing.T) {
	zero := time.Duration(0)
	b := NewBuilder(BuilderOptions{DeltaFlushInterval: &zero})
	at := time.Date(2026, 9, 5, 10, 11, 12, 345000000, time.Local)
	result := b.OnEvent(Event{Type: "compaction:start", Timestamp: at, Payload: map[string]any{
		"loop_name": "root", "compaction_id": "cmp-live", "content": "<compaction-summary>摘要</compaction-summary>",
	}})
	turn, ok := result.(TurnProjection)
	if !ok || turn.Kind != KindCompaction || turn.StartedAt == nil || *turn.StartedAt != "2026-09-05T10:11:12.345000" {
		t.Fatalf("compaction result=%#v", result)
	}
	notification := b.OnEvent(Event{Type: "bg:started", Timestamp: at, Payload: map[string]any{
		"loop_name": "root", "task_id": "task-1", "description": "执行任务",
	}})
	n, ok := notification.(TurnProjection)
	if !ok || n.Role != RoleSystem || n.Blocks[0].Type != ContentSystemNotification {
		t.Fatalf("notification=%#v", notification)
	}
}

func TestBuilderRoutesChildPauseOnLiveTurns(t *testing.T) {
	zero := time.Duration(0)
	b := NewBuilder(BuilderOptions{DeltaFlushInterval: &zero})
	at := time.Date(2026, 9, 5, 10, 0, 0, 0, time.Local)
	b.OnEvent(Event{Type: "loop:turn", Timestamp: at, Payload: map[string]any{"loop_name": "root", "turn_id": "root-turn"}})
	b.OnEvent(Event{Type: "llm:tool_call:created", Timestamp: at, Payload: map[string]any{"loop_name": "root", "id": "fork-1", "function": map[string]any{"name": "fork:Agent", "arguments": "{}"}}})
	b.OnEvent(Event{Type: "loop:turn", Timestamp: at, Payload: map[string]any{"loop_name": "agent:child", "turn_id": "child-turn"}})
	b.OnEvent(Event{Type: "llm:tool_call:created", Timestamp: at, Payload: map[string]any{"loop_name": "agent:child", "id": "ask-1", "function": map[string]any{"name": "AskUserQuestion", "arguments": "{}"}}})
	result := b.OnEvent(Event{Type: "loop:child_pause", Timestamp: at, Payload: map[string]any{
		"loop_name": "agent:child", "child_loop_name": "agent:child", "child_pause_tool_call_id": "ask-1",
		"parent_loop_name": "root", "parent_fork_tool_call_id": "fork-1", "description": "检查",
		"pause_tool_data": map[string]any{"name": "AskUserQuestion", "tool_call_id": "ask-1", "arguments": map[string]any{"questions": []any{map[string]any{"question": "确认？", "options": []any{map[string]any{"label": "是", "description": "继续"}, map[string]any{"label": "否", "description": "停止"}}, "multiSelect": false}}}},
	}})
	if result == nil || b.PendingChildPauses["ask-1"] == nil {
		t.Fatalf("child pause result=%#v pending=%#v", result, b.PendingChildPauses)
	}
	if b.ActiveTurns["agent:child"].ToolCalls[0].Status != ToolAwaitingAnswer || b.ActiveTurns["root"].ToolCalls[0].Status != ToolAwaitingAnswer {
		t.Fatalf("child=%#v root=%#v", b.ActiveTurns["agent:child"].ToolCalls, b.ActiveTurns["root"].ToolCalls)
	}
}

func TestBuilderHistoryRoutesSpecialEntries(t *testing.T) {
	entries := []map[string]any{
		{"id": "root", "kind": "message", "loop_name": "root", "message": map[string]any{"role": "assistant", "tool_calls": []any{map[string]any{"id": "fork", "function": map[string]any{"name": "fork:Agent", "arguments": "{}"}}}}},
		{"id": "child", "kind": "message", "loop_name": "agent:c", "message": map[string]any{"role": "assistant", "tool_calls": []any{map[string]any{"id": "ask", "function": map[string]any{"name": "AskUserQuestion", "arguments": `{"questions":[{"question":"Q"}]}`}}}}},
		{"id": "pause", "kind": "child_pause", "loop_name": "root", "data": map[string]any{"child_loop_name": "agent:c", "child_pause_tool_call_id": "ask", "parent_fork_tool_call_id": "fork", "pause_tool_data": map[string]any{"name": "builtin:AskUserQuestion", "tool_call_id": "ask", "arguments": map[string]any{"questions": []any{map[string]any{"question": "Q"}}}, "source_loop": map[string]any{"name": "agent:c", "description": "检查"}}}},
		{"id": "parent-result", "kind": "message", "loop_name": "root", "message": map[string]any{"role": "tool", "tool_call_id": "fork", "content": "等待回答"}},
		{"id": "cmp", "kind": "compaction", "loop_name": "root", "message": map[string]any{"content": "<compaction-summary>摘要</compaction-summary>"}, "data": map[string]any{"compaction_id": "cmp", "tokens_before": 10, "tokens_after": 5}},
	}
	turns, err := NewBuilder(BuilderOptions{}).FromHistory(entries)
	if err != nil || len(turns) != 3 {
		t.Fatalf("turns=%#v err=%v", turns, err)
	}
	if turns[0].ToolCalls[0].Status != ToolAwaitingAnswer || turns[1].ToolCalls[0].Status != ToolAwaitingAnswer || turns[2].Kind != KindCompaction {
		t.Fatalf("special history turns=%#v", turns)
	}
	if call := turns[1].ToolCalls[0]; call.ToolName != "AskUserQuestion" || call.Arguments != `{"questions": [{"question": "Q"}]}` {
		t.Fatalf("paused child call=%+v", call)
	}
}

func TestBuilderHistoryReappliesChildPauseAfterSeparateSubagentLog(t *testing.T) {
	// sessions.ReadHistory keeps child logs in History.Subagents. The root
	// child_pause marker can consequently precede the child assistant message
	// in the flattened snapshot; the final projection must still match the
	// live awaiting_answer state on both sides of the fork.
	history := sessions.History{
		Entries: []sessions.Entry{
			sessionEntry(t, `{"id":"root","kind":"message","loop_name":"root","message":{"role":"assistant","tool_calls":[{"id":"fork-1","function":{"name":"Agent","arguments":"{}"}}]}}`),
			sessionEntry(t, `{"id":"pause","kind":"child_pause","loop_name":"root","parent_id":"root","data":{"child_loop_name":"agent:child","child_pause_tool_call_id":"ask-1","parent_fork_tool_call_id":"fork-1","pause_tool_data":{"name":"AskUserQuestion","tool_call_id":"ask-1","arguments":{"questions":[{"question":"确认？"}]},"source_loop":{"name":"agent:child","description":"检查"}}}}`),
		},
		Subagents: map[string][]sessions.Entry{
			"child": {
				sessionEntry(t, `{"id":"child-ask","kind":"message","loop_name":"agent:child","message":{"role":"assistant","_parent_fork_tool_call_id":"fork-1","tool_calls":[{"id":"ask-1","function":{"name":"AskUserQuestion","arguments":"{\"questions\":[{\"question\":\"确认？\"}]}"}}]}}`),
			},
		},
	}
	turns, err := NewBuilder(BuilderOptions{}).FromHistory(history)
	if err != nil {
		t.Fatal(err)
	}
	var root, child *TurnProjection
	for i := range turns {
		switch turns[i].LoopID {
		case "root":
			root = &turns[i]
		case "agent:child":
			child = &turns[i]
		}
	}
	if root == nil || child == nil || len(root.ToolCalls) != 1 || len(child.ToolCalls) != 1 {
		t.Fatalf("separate child history turns=%#v", turns)
	}
	if root.ToolCalls[0].Status != ToolAwaitingAnswer || child.ToolCalls[0].Status != ToolAwaitingAnswer {
		t.Fatalf("pause was not reapplied: root=%#v child=%#v", root.ToolCalls, child.ToolCalls)
	}
	if result, ok := child.ToolCalls[0].Result.(string); !ok || !strings.Contains(result, "确认？") {
		t.Fatalf("child question result=%#v", child.ToolCalls[0].Result)
	}
}

func TestVisibleHistoryExcludesUnrelatedSeparateSubagentLog(t *testing.T) {
	history := sessions.History{
		Entries: []sessions.Entry{
			sessionEntry(t, `{"id":"root","kind":"message","loop_name":"root","message":{"role":"user","content":"开始"}}`),
			sessionEntry(t, `{"id":"fork-good","kind":"message","loop_name":"root","parent_id":"root","message":{"role":"assistant","tool_calls":[{"id":"fork-good","function":{"name":"Agent","arguments":"{}"}}]}}`),
			sessionEntry(t, `{"id":"selected","kind":"message","loop_name":"root","parent_id":"fork-good","message":{"role":"assistant","content":"当前分支"}}`),
			sessionEntry(t, `{"id":"fork-other","kind":"message","loop_name":"root","parent_id":"root","activate_branch":false,"message":{"role":"assistant","tool_calls":[{"id":"fork-other","function":{"name":"Agent","arguments":"{}"}}]}}`),
		},
		Subagents: map[string][]sessions.Entry{
			"good": {
				sessionEntry(t, `{"id":"good-child","kind":"message","loop_name":"agent:good","message":{"role":"assistant","_parent_fork_tool_call_id":"fork-good","content":"关联子任务"}}`),
			},
			"other": {
				sessionEntry(t, `{"id":"other-child","kind":"message","loop_name":"agent:other","message":{"role":"assistant","_parent_fork_tool_call_id":"fork-other","content":"无关子任务"}}`),
			},
		},
	}
	tip := "selected"
	turns, err := NewBuilder(BuilderOptions{}).FromHistory(history, &tip)
	if err != nil {
		t.Fatal(err)
	}
	for _, turn := range turns {
		if turn.LoopID == "agent:other" {
			t.Fatalf("unrelated child leaked into selected branch: %#v", turns)
		}
	}
	foundGood := false
	for _, turn := range turns {
		if turn.LoopID == "agent:good" {
			foundGood = true
		}
	}
	if !foundGood {
		t.Fatalf("associated child was dropped: %#v", turns)
	}
}

func TestDerivedActiveBranchFiltersSeparateChildLogsAfterRewind(t *testing.T) {
	history := sessions.History{
		Entries: []sessions.Entry{
			sessionEntry(t, `{"id":"root","kind":"message","loop_name":"root","message":{"role":"user","content":"开始"}}`),
			sessionEntry(t, `{"id":"old-fork","kind":"message","loop_name":"root","parent_id":"root","message":{"role":"assistant","tool_calls":[{"id":"fork-old","function":{"name":"Agent","arguments":"{}"}}]}}`),
			sessionEntry(t, `{"kind":"rewind_marker","target_id":"root"}`),
			sessionEntry(t, `{"id":"new-fork","kind":"message","loop_name":"root","parent_id":"root","message":{"role":"assistant","tool_calls":[{"id":"fork-new","function":{"name":"Agent","arguments":"{}"}}]}}`),
		},
		Subagents: map[string][]sessions.Entry{
			"old": {
				sessionEntry(t, `{"id":"old-child","kind":"message","loop_name":"agent:old","message":{"role":"assistant","_parent_fork_tool_call_id":"fork-old","content":"废弃子任务"}}`),
			},
			"new": {
				sessionEntry(t, `{"id":"new-child","kind":"message","loop_name":"agent:new","message":{"role":"assistant","_parent_fork_tool_call_id":"fork-new","content":"当前子任务"}}`),
			},
		},
	}
	turns, err := NewBuilder(BuilderOptions{}).FromHistory(history)
	if err != nil {
		t.Fatal(err)
	}
	for _, turn := range turns {
		if turn.LoopID == "agent:old" {
			t.Fatalf("child from rewound branch leaked: %#v", turns)
		}
	}
	foundNew := false
	for _, turn := range turns {
		if turn.LoopID == "agent:new" {
			foundNew = true
		}
	}
	if !foundNew {
		t.Fatalf("child from selected branch was dropped: %#v", turns)
	}
}

func TestVisibleHistoryAcceptsLegacyEntryLevelSourceLoop(t *testing.T) {
	history := sessions.History{
		Entries: []sessions.Entry{
			sessionEntry(t, `{"id":"root","kind":"message","loop_name":"root","message":{"role":"assistant","tool_calls":[{"id":"fork-legacy","function":{"name":"Agent","arguments":"{}"}}]}}`),
			sessionEntry(t, `{"id":"pause","kind":"child_pause","loop_name":"root","data":{"parent_fork_tool_call_id":"fork-legacy","source_loop":{"name":"agent:legacy","description":"旧格式"},"pause_tool_data":{"name":"AskUserQuestion","tool_call_id":"ask-legacy","arguments":{"questions":[]}}}}`),
		},
		Subagents: map[string][]sessions.Entry{
			"legacy": {
				sessionEntry(t, `{"id":"legacy-ask","kind":"message","loop_name":"agent:legacy","message":{"role":"assistant","tool_calls":[{"id":"ask-legacy","function":{"name":"AskUserQuestion","arguments":"{}"}}]}}`),
			},
		},
	}
	turns, err := NewBuilder(BuilderOptions{}).FromHistory(history)
	if err != nil {
		t.Fatal(err)
	}
	for _, turn := range turns {
		if turn.LoopID == "agent:legacy" {
			return
		}
	}
	t.Fatalf("legacy entry-level source_loop child was dropped: %#v", turns)
}

func TestVisibleHistoryKeepsUnlinkedChildOnOrdinaryReload(t *testing.T) {
	history := sessions.History{
		Entries: []sessions.Entry{
			sessionEntry(t, `{"id":"root","kind":"message","loop_name":"root","message":{"role":"user","content":"开始"}}`),
		},
		Subagents: map[string][]sessions.Entry{
			"legacy": {
				// Older child logs have no parent_id or fork marker. They remain
				// visible on an ordinary (non-branch-selected) history reload.
				sessionEntry(t, `{"id":"legacy-child","kind":"message","loop_name":"agent:legacy","message":{"role":"assistant","content":"旧子任务"}}`),
			},
		},
	}
	turns, err := NewBuilder(BuilderOptions{}).FromHistory(history)
	if err != nil {
		t.Fatal(err)
	}
	for _, turn := range turns {
		if turn.LoopID == "agent:legacy" {
			return
		}
	}
	t.Fatalf("unlinked child disappeared on ordinary reload: %#v", turns)
}

func TestVisibleHistoryDoesNotTreatDeprecationMetadataAsBranchSelection(t *testing.T) {
	active := true
	history := sessions.History{
		Entries: []sessions.Entry{
			sessionEntry(t, `{"id":"root","kind":"message","loop_name":"root","message":{"role":"user","content":"开始"}}`),
			sessionEntry(t, `{"id":"mark","kind":"mark_deprecated","parent_id":"root","entry_ids":["root"]}`),
			sessionEntry(t, `{"id":"restore","kind":"restore_deprecated","parent_id":"mark","entry_ids":["root"]}`),
			sessionEntry(t, `{"id":"active","kind":"message","loop_name":"root","parent_id":"restore","activate_branch":true,"message":{"role":"assistant","content":"继续"}}`),
		},
		Subagents: map[string][]sessions.Entry{
			"legacy": {
				sessionEntry(t, `{"id":"legacy-child","kind":"message","loop_name":"agent:legacy","message":{"role":"assistant","content":"旧子任务"}}`),
			},
		},
	}
	// Keep the local variable so this fixture documents that true is the normal
	// activation value; the JSON decoder stores it as a pointer in Entry.
	history.Entries[3].ActivateBranch = &active
	turns, err := NewBuilder(BuilderOptions{}).FromHistory(history)
	if err != nil {
		t.Fatal(err)
	}
	for _, turn := range turns {
		if turn.LoopID == "agent:legacy" {
			return
		}
	}
	t.Fatalf("deprecation metadata incorrectly hid legacy child: %#v", turns)
}

func TestBuilderHistoryRestoresRepairedAskUserQuestions(t *testing.T) {
	entries := []map[string]any{
		{
			"id":        "root",
			"kind":      "message",
			"loop_name": "root",
			"message": map[string]any{
				"role": "assistant",
				"tool_calls": []any{map[string]any{
					"id": "ask",
					"function": map[string]any{
						"name":      "AskUserQuestion",
						"arguments": `{"questions":"[{\"question\":\"错误形状\"}]"}`,
					},
				}},
			},
		},
		{
			"id":        "tool",
			"kind":      "message",
			"loop_name": "root",
			"message": map[string]any{
				"role":         "tool",
				"tool_call_id": "ask",
				"content":      `{"questions":[{"question":"修复后的问题"}]}`,
			},
		},
	}
	turns, err := NewBuilder(BuilderOptions{}).FromHistory(entries)
	if err != nil {
		t.Fatal(err)
	}
	if len(turns) != 1 || len(turns[0].ToolCalls) != 1 {
		t.Fatalf("turns=%#v", turns)
	}
	call := turns[0].ToolCalls[0]
	if call.Status != ToolAwaitingAnswer {
		t.Fatalf("status=%q", call.Status)
	}
	result, ok := call.Result.(string)
	if !ok || !strings.Contains(result, "修复后的问题") || strings.Contains(result, "错误形状") {
		t.Fatalf("result=%q", result)
	}
}

func TestBuilderHistoryRetainsMetadataOnlyFailedCompaction(t *testing.T) {
	entries := []map[string]any{{
		"id":        "failed-compaction",
		"kind":      "compaction",
		"loop_name": "root",
		"timestamp": "2026-09-05T10:11:12.345000+08:00",
		"data": map[string]any{
			"compaction_id": "cmp-failed",
			"status":        "failed",
		},
	}}
	turns, err := NewBuilder(BuilderOptions{}).FromHistory(entries)
	if err != nil {
		t.Fatal(err)
	}
	if len(turns) != 1 || turns[0].Status != StatusFailed {
		t.Fatalf("metadata-only failed compaction should remain visible: %#v", turns)
	}
	if turns[0].FallbackApplied == nil || *turns[0].FallbackApplied {
		t.Fatalf("metadata-only non-fallback failure should expose false: %#v", turns[0])
	}
}

func TestBuilderHistoryCompactionDoesNotUsePersistenceTimestamp(t *testing.T) {
	entries := []map[string]any{{
		"id":        "compaction-entry",
		"kind":      "compaction",
		"loop_name": "root",
		"timestamp": "2026-09-05T10:11:12.345000+08:00",
		"message":   map[string]any{"role": "user", "content": "<compaction-summary>摘要</compaction-summary>"},
		"data":      map[string]any{"compaction_id": "cmp-history"},
	}}
	turns, err := NewBuilder(BuilderOptions{}).FromHistory(entries)
	if err != nil {
		t.Fatal(err)
	}
	if len(turns) != 1 || turns[0].StartedAt != nil || turns[0].DurationMS != nil {
		t.Fatalf("history compaction timing=%v", turns)
	}
}

func TestBuilderHistoryCompactionUsesRecordedTiming(t *testing.T) {
	entries := []map[string]any{{
		"id":        "compaction-entry",
		"kind":      "compaction",
		"loop_name": "root",
		"timestamp": "2026-09-05T10:11:12.345000+08:00",
		"message":   map[string]any{"role": "user", "content": "<compaction-summary>摘要</compaction-summary>"},
		"data": map[string]any{
			"compaction_id": "cmp-history",
			"started_at":    "2026-09-05T10:10:00.000000+00:00",
			"duration_ms":   json.Number("800"),
		},
	}}
	turns, err := NewBuilder(BuilderOptions{}).FromHistory(entries)
	if err != nil || len(turns) != 1 {
		t.Fatalf("turns=%v err=%v", turns, err)
	}
	if turns[0].StartedAt == nil || *turns[0].StartedAt != "2026-09-05T10:10:00.000000+00:00" {
		t.Fatalf("recorded started_at not honoured: %v", turns[0].StartedAt)
	}
	if turns[0].DurationMS == nil || *turns[0].DurationMS != 800 {
		t.Fatalf("recorded duration not honoured: %v", turns[0].DurationMS)
	}
}

func TestBuilderLiveCompactionUsesRecordedTiming(t *testing.T) {
	zero := time.Duration(0)
	b := NewBuilder(BuilderOptions{DeltaFlushInterval: &zero})
	at := time.Date(2026, 9, 5, 10, 11, 12, 345000000, time.UTC)
	result := b.OnEvent(Event{Type: "compaction:end", Timestamp: at, Payload: map[string]any{
		"loop_name": "root", "compaction_id": "cmp-live",
		"started_at": "2026-09-05T10:11:00.000000+00:00", "duration_ms": 450,
	}})
	turn, ok := result.(TurnProjection)
	if !ok {
		t.Fatalf("result=%#v", result)
	}
	if turn.StartedAt == nil || *turn.StartedAt != "2026-09-05T10:11:00.000000+00:00" {
		t.Fatalf("real started_at must beat the event timestamp: %v", turn.StartedAt)
	}
	if turn.DurationMS == nil || *turn.DurationMS != 450 {
		t.Fatalf("duration=%v", turn.DurationMS)
	}
}

type implicitBranchProjectionStore struct {
	primary []map[string]any
	all     []map[string]any
}

func (s implicitBranchProjectionStore) Entries(_ *string) ([]map[string]any, error) {
	return s.primary, nil
}

func (s implicitBranchProjectionStore) AllEntries() []map[string]any {
	return s.all
}

func TestMethodHistoryStoreKeepsImplicitBranchFiltering(t *testing.T) {
	root := map[string]any{
		"id": "root", "kind": "message", "loop_name": "root",
		"message": map[string]any{"role": "assistant", "tool_calls": []any{
			map[string]any{"id": "fork-good", "function": map[string]any{"name": "Agent", "arguments": "{}"}},
		}},
	}
	goodChild := map[string]any{
		"id": "good-child", "kind": "message", "loop_name": "agent:good",
		"message": map[string]any{"role": "assistant", "_parent_fork_tool_call_id": "fork-good", "content": "当前子任务"},
	}
	otherChild := map[string]any{
		"id": "other-child", "kind": "message", "loop_name": "agent:other",
		"message": map[string]any{"role": "assistant", "content": "废弃子任务"},
	}
	store := implicitBranchProjectionStore{
		primary: []map[string]any{root},
		all:     []map[string]any{root, goodChild, otherChild},
	}
	turns, err := NewBuilder(BuilderOptions{}).FromHistory(store)
	if err != nil {
		t.Fatal(err)
	}
	foundGood, foundOther := false, false
	for _, turn := range turns {
		foundGood = foundGood || turn.LoopID == "agent:good"
		foundOther = foundOther || turn.LoopID == "agent:other"
	}
	if !foundGood || foundOther {
		t.Fatalf("implicit active branch child filtering good=%v other=%v turns=%#v", foundGood, foundOther, turns)
	}
}

func TestBootstrapKeepsCompactionOutOfMutableLatestIndex(t *testing.T) {
	entries := []map[string]any{
		{"id": "assistant-1", "kind": "message", "loop_name": "root", "message": map[string]any{"role": "assistant", "content": "完成"}},
		{"id": "compaction-entry", "kind": "compaction", "loop_name": "root", "message": map[string]any{"content": "<compaction-summary>整理</compaction-summary>"}, "data": map[string]any{"compaction_id": "cmp-1"}},
	}
	b := NewBuilder(BuilderOptions{})
	if err := b.Bootstrap(entries); err != nil {
		t.Fatal(err)
	}
	if got := b.LastTurnIDs["root"]; got != "assistant-1" {
		t.Fatalf("bootstrap mutable latest id=%q, want assistant turn", got)
	}
	if latest := b.LatestTurns["root"]; latest == nil || latest.TurnID != "assistant-1" || latest.Kind == KindCompaction {
		t.Fatalf("bootstrap mutable latest projection=%#v", latest)
	}
	if compaction := b.TurnsByID["compaction:cmp-1"]; compaction == nil || compaction.Kind != KindCompaction {
		t.Fatalf("final compaction missing from TurnsByID: %#v", b.TurnsByID)
	}
}

func TestBootstrapKeepsHistoryMarkersOutOfMutableLatestIndex(t *testing.T) {
	markerCases := []struct {
		name   string
		marker map[string]any
	}{
		{
			name: "mode_change",
			marker: map[string]any{
				"id": "mode-1", "kind": "mode_change", "loop_name": "root",
				"data": map[string]any{"from": "executing", "to": "planning"},
			},
		},
		{
			name: "planning_enter",
			marker: map[string]any{
				"id": "planning-enter-1", "kind": "planning_enter", "loop_name": "root",
			},
		},
		{
			name: "plan_status",
			marker: map[string]any{
				"id": "plan-1", "kind": "plan_status", "loop_name": "root",
				"data": map[string]any{"plan_yaml": "steps", "statuses": map[string]any{"one": "done"}},
			},
		},
		{
			name: "workspace_change",
			marker: map[string]any{
				"id": "workspace-1", "kind": "workspace_change", "loop_name": "root",
				"data": map[string]any{"from": "/old", "to": "/new"},
			},
		},
	}
	for _, tc := range markerCases {
		t.Run(tc.name, func(t *testing.T) {
			entries := []map[string]any{
				{
					"id": "parent-1", "kind": "message", "loop_name": "root",
					"message": map[string]any{"role": "assistant", "tool_calls": []any{
						map[string]any{"id": "fork-1", "function": map[string]any{"name": "Agent", "arguments": "{}"}},
					}},
				},
				{
					"id": "child-1", "kind": "message", "loop_name": "agent:child",
					"message": map[string]any{"role": "assistant", "tool_calls": []any{
						map[string]any{"id": "ask-1", "function": map[string]any{"name": "AskUserQuestion", "arguments": "{}"}},
					}},
				},
				{
					"id": "pause-1", "kind": "child_pause", "loop_name": "root",
					"data": map[string]any{
						"parent_fork_tool_call_id": "fork-1",
						"pause_tool_data": map[string]any{
							"name": "AskUserQuestion", "tool_call_id": "ask-1",
							"arguments":   map[string]any{"questions": []any{map[string]any{"question": "确认？"}}},
							"source_loop": map[string]any{"name": "agent:child", "description": "检查"},
						},
					},
				},
				tc.marker,
			}
			b := NewBuilder(BuilderOptions{})
			if err := b.Bootstrap(entries); err != nil {
				t.Fatal(err)
			}
			if latest := b.LatestTurns["root"]; latest == nil || latest.TurnID != "parent-1" {
				t.Fatalf("marker replaced mutable parent turn: %#v", latest)
			}
			if got := b.LastTurnIDs["root"]; got != "parent-1" {
				t.Fatalf("marker replaced mutable parent id: %q", got)
			}
			if marker := b.TurnsByID[asString(tc.marker["id"])]; marker == nil {
				t.Fatalf("marker disappeared from historical index: %#v", b.TurnsByID)
			}
			if parent := b.LatestTurns["root"]; parent.ToolCalls[0].Status != ToolAwaitingAnswer {
				t.Fatalf("parent pause state=%q, want awaiting_answer", parent.ToolCalls[0].Status)
			}
			result := b.OnEvent(Event{Type: "loop:ask_user_answer", Payload: map[string]any{
				"loop_name": "agent:child", "tool_call_id": "ask-1",
			}})
			updates, ok := result.([]ProjectionEventResult)
			if !ok || len(updates) != 2 {
				t.Fatalf("answer updates=%#v", result)
			}
			if parent := b.LatestTurns["root"]; parent == nil || parent.ToolCalls[0].Status != ToolDone {
				t.Fatalf("parent was not cleared after marker: %#v", parent)
			}
			if child := b.LatestTurns["agent:child"]; child == nil || child.ToolCalls[0].Status != ToolDone {
				t.Fatalf("child was not cleared after marker: %#v", child)
			}
		})
	}
}

func TestBootstrapChildAnswerAfterCompactionUpdatesAssistantTurns(t *testing.T) {
	entries := []map[string]any{
		{
			"id": "parent-1", "kind": "message", "loop_name": "root",
			"message": map[string]any{"role": "assistant", "tool_calls": []any{
				map[string]any{"id": "fork-1", "function": map[string]any{"name": "Agent", "arguments": "{}"}},
			}},
		},
		{
			"id": "child-1", "kind": "message", "loop_name": "agent:child",
			"message": map[string]any{"role": "assistant", "tool_calls": []any{
				map[string]any{"id": "ask-1", "function": map[string]any{"name": "AskUserQuestion", "arguments": "{}"}},
			}},
		},
		{
			"id": "pause-1", "kind": "child_pause", "loop_name": "root",
			"data": map[string]any{
				"parent_fork_tool_call_id": "fork-1",
				"pause_tool_data": map[string]any{
					"name": "AskUserQuestion", "tool_call_id": "ask-1",
					"arguments":   map[string]any{"questions": []any{map[string]any{"question": "确认？"}}},
					"source_loop": map[string]any{"name": "agent:child", "description": "检查"},
				},
			},
		},
		{
			"id": "compaction-1", "kind": "compaction", "loop_name": "root",
			"message": map[string]any{"content": "<compaction-summary>整理</compaction-summary>"},
			"data":    map[string]any{"compaction_id": "cmp-1"},
		},
	}
	b := NewBuilder(BuilderOptions{})
	if err := b.Bootstrap(entries); err != nil {
		t.Fatal(err)
	}
	if b.PendingChildPauses["ask-1"] == nil {
		t.Fatalf("bootstrap lost pending child pause: %#v", b.PendingChildPauses)
	}
	if latest := b.LatestTurns["root"]; latest == nil || latest.TurnID != "parent-1" {
		t.Fatalf("compaction hid parent mutable turn: %#v", latest)
	}
	result := b.OnEvent(Event{Type: "loop:ask_user_answer", Payload: map[string]any{
		"loop_name": "agent:child", "tool_call_id": "ask-1",
	}})
	updates, ok := result.([]ProjectionEventResult)
	if !ok || len(updates) != 2 {
		t.Fatalf("answer updates=%#v", result)
	}
	if parent := b.LatestTurns["root"]; parent == nil || parent.ToolCalls[0].Status != ToolDone {
		t.Fatalf("parent was not cleared after compaction: %#v", parent)
	}
	if child := b.LatestTurns["agent:child"]; child == nil || child.ToolCalls[0].Status != ToolDone {
		t.Fatalf("child was not cleared after compaction: %#v", child)
	}
	if compaction := b.TurnsByID["compaction:cmp-1"]; compaction == nil || compaction.Kind != KindCompaction {
		t.Fatalf("compaction disappeared after answer: %#v", compaction)
	}
}

func TestMalformedCompactionDoesNotConsumeSequence(t *testing.T) {
	zero := time.Duration(0)
	b := NewBuilder(BuilderOptions{DeltaFlushInterval: &zero})
	if got := b.OnEvent(Event{Type: "compaction:start", Timestamp: time.Unix(0, 0), Payload: map[string]any{
		"loop_name": "root",
	}}); got != nil {
		t.Fatalf("malformed compaction result=%#v", got)
	}
	turn, ok := b.OnEvent(Event{Type: "compaction:start", Timestamp: time.Unix(0, 0), Payload: map[string]any{
		"loop_name": "root", "compaction_id": "cmp-valid",
	}}).(TurnProjection)
	if !ok {
		t.Fatalf("valid compaction result=%#v", turn)
	}
	if turn.Sequence != 1 {
		t.Fatalf("valid compaction sequence=%d, want 1", turn.Sequence)
	}
}

func TestCompactionRejectsUnsignedIntegerOverflow(t *testing.T) {
	turn, err := BuildCompactionTurn(CompactionTurnOptions{
		Sequence:     1,
		CompactionID: "cmp-overflow",
		Status:       StatusCompleted,
		TokensBefore: json.Number("9223372036854775808"),
		TokensAfter:  json.Number("1"),
	})
	if err != nil {
		t.Fatal(err)
	}
	if turn.TokensBefore != nil || turn.SavedRatio != nil {
		t.Fatalf("overflowing token count should be omitted, got before=%v ratio=%v", turn.TokensBefore, turn.SavedRatio)
	}
}

func TestHistoryAnsweredChildAskUserResultKeepsSourceLoop(t *testing.T) {
	history := sessions.History{
		Entries: []sessions.Entry{
			sessionEntry(t, `{"id":"root","kind":"message","loop_name":"root","message":{"role":"assistant","tool_calls":[{"id":"fork-1","function":{"name":"Agent","arguments":"{}"}}]}}`),
			sessionEntry(t, `{"id":"pause","kind":"child_pause","loop_name":"root","parent_id":"root","data":{"parent_fork_tool_call_id":"fork-1","pause_tool_data":{"name":"AskUserQuestion","tool_call_id":"ask-1","arguments":{"questions":[{"question":"确认？"}]},"source_loop":{"name":"agent:child","description":"检查"}}}}`),
			sessionEntry(t, `{"id":"answer","kind":"ask_user_answer","loop_name":"root","parent_id":"pause","data":{"tool_call_id":"ask-1","answer":"确认"}}`),
		},
		Subagents: map[string][]sessions.Entry{
			"child": {
				sessionEntry(t, `{"id":"child-ask","kind":"message","loop_name":"agent:child","message":{"role":"assistant","tool_calls":[{"id":"ask-1","function":{"name":"AskUserQuestion","arguments":"{\"questions\":[{\"question\":\"确认？\"}]}"}}]}}`),
				sessionEntry(t, `{"id":"child-result","kind":"message","loop_name":"agent:child","message":{"role":"tool","tool_call_id":"ask-1","content":"{\"questions\":[{\"question\":\"确认后的问题\"}]}"}}`),
			},
		},
	}
	turns, err := NewBuilder(BuilderOptions{}).FromHistory(history)
	if err != nil {
		t.Fatal(err)
	}
	for _, turn := range turns {
		if turn.LoopID != "agent:child" || len(turn.ToolCalls) == 0 {
			continue
		}
		result, ok := turn.ToolCalls[0].Result.(string)
		if !ok || !strings.Contains(result, `"source_loop": {"loop_name": "agent:child", "description": "检查"}`) {
			t.Fatalf("answered child result=%#v", turn.ToolCalls[0].Result)
		}
		return
	}
	t.Fatalf("child AskUser turn missing: %#v", turns)
}

func TestHistoryAnsweredChildPauseClearsDeferredChildTurn(t *testing.T) {
	history := sessions.History{
		Entries: []sessions.Entry{
			sessionEntry(t, `{"id":"parent-1","kind":"message","loop_name":"root","message":{"role":"assistant","tool_calls":[{"id":"fork-1","function":{"name":"Agent","arguments":"{}"}}]}}`),
			sessionEntry(t, `{"id":"pause-1","kind":"child_pause","loop_name":"root","parent_id":"parent-1","data":{"parent_fork_tool_call_id":"fork-1","pause_tool_data":{"name":"AskUserQuestion","tool_call_id":"ask-1","arguments":{"questions":[{"question":"确认？"}]},"source_loop":{"name":"agent:child","description":"检查"}}}}`),
			sessionEntry(t, `{"id":"answer-1","kind":"ask_user_answer","loop_name":"agent:child","parent_id":"pause-1","data":{"tool_call_id":"ask-1","answer":"确认"}}`),
		},
		Subagents: map[string][]sessions.Entry{
			"child": {
				sessionEntry(t, `{"id":"child-1","kind":"message","loop_name":"agent:child","message":{"role":"assistant","tool_calls":[{"id":"ask-1","function":{"name":"AskUserQuestion","arguments":"{\"questions\":[{\"question\":\"确认？\"}]}"}}]}}`),
				sessionEntry(t, `{"id":"child-continue","kind":"message","loop_name":"agent:child","parent_id":"child-1","message":{"role":"assistant","content":"继续处理"}}`),
			},
		},
	}
	b := NewBuilder(BuilderOptions{})
	if err := b.Bootstrap(history); err != nil {
		t.Fatal(err)
	}
	if len(b.PendingChildPauses) != 0 {
		t.Fatalf("answered child pause remained pending: %#v", b.PendingChildPauses)
	}
	if parent := b.LatestTurns["root"]; parent == nil || parent.ToolCalls[0].Status != ToolDone {
		t.Fatalf("parent answer state=%#v", parent)
	}
	if child := b.TurnsByID["child-1"]; child == nil || len(child.ToolCalls) != 1 || child.ToolCalls[0].Status != ToolDone {
		t.Fatalf("deferred child answer state=%#v", child)
	} else if !hasToolResultBlock(child, "ask-1") {
		t.Fatalf("deferred child answer lost live result shape: %#v", child)
	} else if child.ToolCalls[0].ToolName != "AskUserQuestion" || child.ToolCalls[0].Arguments != `{"questions":[{"question":"确认？"}]}` {
		t.Fatalf("deferred child answer arguments=%#v", child.ToolCalls[0])
	}
}

func TestCompactionInfersExplicitTimezoneWhenOverrideIsNil(t *testing.T) {
	at := time.Date(2026, 9, 5, 10, 11, 12, 345000000, time.FixedZone("CST", 8*60*60))
	turn, err := NewCompactionTracker().Project("compaction:start", "root", at, map[string]any{"compaction_id": "cmp-zone"}, 1)
	if err != nil || turn == nil || turn.StartedAt == nil {
		t.Fatalf("turn=%#v err=%v", turn, err)
	}
	if got := *turn.StartedAt; got != "2026-09-05T10:11:12.345000+08:00" {
		t.Fatalf("inferred timezone=%q", got)
	}
}
