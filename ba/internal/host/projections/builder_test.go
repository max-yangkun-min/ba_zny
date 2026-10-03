package projections

import (
	"encoding/json"
	"math"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

type nonNilableReflectionStore struct{}

func (nonNilableReflectionStore) Entries(*string) ([]map[string]any, int) {
	return []map[string]any{}, 0
}

func testEvent(kind string, at time.Time, payload map[string]any) Event {
	return Event{Type: kind, Timestamp: at, Payload: payload, SessionID: "s-1"}
}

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

func TestProjectionBuilderOrdinaryStreamAndToolResult(t *testing.T) {
	start := time.Date(2026, 9, 5, 10, 0, 0, 0, time.UTC)
	interval := time.Duration(0)
	b := NewBuilder(BuilderOptions{
		DisplayNameResolver: func(name string) string {
			if name == "Bash" {
				return "执行命令"
			}
			return name
		},
		DeltaFlushInterval: &interval,
	})
	if got := b.OnEvent(testEvent("loop:turn", start, map[string]any{
		"loop_name": "root", "turn_id": "turn-1", "model": "gpt-test", "context_window": 8192,
	})); got == nil {
		t.Fatal("loop:turn must emit an initial projection")
	}
	b.OnEvent(testEvent("llm:thinking:delta", start.Add(time.Second), map[string]any{"content": "先"}))
	b.OnEvent(testEvent("llm:content:delta", start.Add(2*time.Second), map[string]any{"content": "执行"}))
	b.OnEvent(testEvent("llm:tool_call:created", start.Add(3*time.Second), map[string]any{
		"id": "call-1", "function": map[string]any{"name": "Bash", "arguments": `{"cmd":"ls"}`},
	}))
	result := b.OnEvent(testEvent("tool:result:done", start.Add(4*time.Second), map[string]any{
		"tool_call_id": "call-1", "content": `{"ok":true}`, "duration_ms": 12.8,
	}))
	turn, ok := result.(TurnProjection)
	if !ok {
		t.Fatalf("tool result should finalize ordinary turn, got %#v", result)
	}
	// No llm:*:done payload carried a real span, so duration_ms stays null
	// instead of being derived from the event timestamps (#2581 A1).
	if turn.Status != StatusCompleted || turn.Model == nil || *turn.Model != "gpt-test" || turn.DurationMS != nil {
		t.Fatalf("unexpected final turn: %#v", turn)
	}
	if got, want := []ContentBlockType{ContentThinking, ContentText, ContentToolUse, ContentToolResult}, []ContentBlockType{turn.Blocks[0].Type, turn.Blocks[1].Type, turn.Blocks[2].Type, turn.Blocks[3].Type}; !reflect.DeepEqual(got, want) {
		t.Fatalf("block order=%v want=%v", got, want)
	}
	if turn.Blocks[1].Content != "执行" || turn.ToolCalls[0].DisplayName != "执行命令" || turn.ToolCalls[0].Status != ToolDone {
		t.Fatalf("ordinary fields not projected: %#v", turn)
	}
	if turn.ToolCalls[0].DurationMS == nil || *turn.ToolCalls[0].DurationMS != 13 {
		t.Fatalf("duration should use Python round-to-even: %#v", turn.ToolCalls[0].DurationMS)
	}
}

func TestModeChangeMarkerUsesPersistedEntryID(t *testing.T) {
	b := NewBuilder(BuilderOptions{})
	result := b.OnEvent(testEvent("mode:change", time.Time{}, map[string]any{
		"loop_name": "root", "from": "executing", "to": "planning", "entry_id": "mode-1",
	}))
	marker, ok := result.(TurnProjection)
	if !ok || marker.ID != "mode-1" || marker.TurnID != "mode-1" {
		t.Fatalf("live marker id=%#v", result)
	}
	turns, err := NewBuilder(BuilderOptions{}).FromHistory([]map[string]any{{
		"id": "mode-1", "kind": "mode_change", "loop_name": "root",
		"data": map[string]any{"from": "executing", "to": "planning"},
	}})
	if err != nil || len(turns) != 1 || turns[0].TurnID != marker.TurnID {
		t.Fatalf("history marker=%#v err=%v", turns, err)
	}
}

func TestAskUserAnswerMarkerKeepsTimestamp(t *testing.T) {
	// 这条标记在消息列表里是一条用户发言：历史与实时两条投影路径都要带上时间，
	// 否则同一条回答在不同渲染路径下时间时有时无（长会话目录也跟着丢）。
	turns, err := NewBuilder(BuilderOptions{}).FromHistory([]map[string]any{{
		"kind": "ask_user_answer", "id": "ask-history", "loop_name": "root",
		"timestamp": "2026-09-14T10:05:01Z",
		"data":      map[string]any{"tool_call_id": "tc-ask", "answer": "用 B 方案"},
	}})
	if err != nil || len(turns) != 1 {
		t.Fatalf("history turns=%#v err=%v", turns, err)
	}
	if turns[0].StartedAt == nil || *turns[0].StartedAt != "2026-09-14T10:05:01Z" {
		t.Fatalf("history marker lost timestamp: %#v", turns[0].StartedAt)
	}

	start := time.Date(2026, 9, 14, 10, 5, 0, 0, time.UTC)
	b := NewBuilder(BuilderOptions{})
	result := b.OnEvent(testEvent("loop:ask_user_answer", start, map[string]any{
		"loop_name": "root", "entry_id": "ask-live", "answer_data": map[string]any{"answer": "用 B 方案"},
	}))
	marker, ok := result.(TurnProjection)
	if !ok || marker.StartedAt == nil || !strings.HasPrefix(*marker.StartedAt, "2026-09-14T10:05:00") {
		t.Fatalf("live marker lost timestamp: %#v", result)
	}
}

func TestProjectionBuilderPreservesPersistedSystemMessages(t *testing.T) {
	turns, err := NewBuilder(BuilderOptions{}).FromHistory([]map[string]any{{
		"kind": "message", "id": "stop-1", "timestamp": "2026-09-05T10:00:00Z",
		"message": map[string]any{"role": "system", "content": "会话因执行超时而停止"},
	}})
	if err != nil || len(turns) != 1 {
		t.Fatalf("system history turns=%#v err=%v", turns, err)
	}
	if turns[0].Role != RoleSystem || turns[0].Status != StatusCompleted || turns[0].Blocks[0].Content != "会话因执行超时而停止" {
		t.Fatalf("system message was not preserved: %#v", turns[0])
	}
}

func TestProjectionBuilderErrorDropsIncompleteToolCall(t *testing.T) {
	start := time.Date(2026, 9, 5, 10, 0, 0, 0, time.UTC)
	zero := time.Duration(0)
	b := NewBuilder(BuilderOptions{DeltaFlushInterval: &zero})
	b.OnEvent(testEvent("loop:turn", start, map[string]any{"turn_id": "failed"}))
	b.OnEvent(testEvent("llm:content:delta", start.Add(time.Second), map[string]any{"content": "partial"}))
	b.OnEvent(testEvent("llm:tool_call:created", start.Add(2*time.Second), map[string]any{
		"id": "partial-call", "function": map[string]any{"name": "Write", "arguments": `{"file_path":`},
	}))
	result := b.OnEvent(testEvent("chat:end", start.Add(3*time.Second), map[string]any{"status": "failed"}))
	turn, ok := result.(TurnProjection)
	if !ok || turn.Status != StatusFailed {
		t.Fatalf("failed chat should finalize, got %#v", result)
	}
	if len(turn.ToolCalls) != 0 || len(turn.Blocks) != 1 || turn.Blocks[0].Type != ContentText {
		t.Fatalf("incomplete tool call leaked: %#v", turn)
	}
}

func TestProjectionBuilderDeltaFlushDistinguishesDefaultAndExplicitZero(t *testing.T) {
	defaultBuilder := NewBuilder(BuilderOptions{})
	if defaultBuilder.deltaFlushInterval != STREAM_DELTA_FLUSH_INTERVAL {
		t.Fatalf("nil interval should use default, got %s", defaultBuilder.deltaFlushInterval)
	}
	zero := time.Duration(0)
	noThrottle := NewBuilder(BuilderOptions{DeltaFlushInterval: &zero})
	if noThrottle.deltaFlushInterval != 0 {
		t.Fatalf("explicit zero should disable coalescing, got %s", noThrottle.deltaFlushInterval)
	}
	start := time.Date(2026, 9, 5, 10, 0, 0, 0, time.UTC)
	noThrottle.OnEvent(testEvent("loop:turn", start, map[string]any{"turn_id": "t"}))
	if got := noThrottle.OnEvent(testEvent("llm:content:delta", start, map[string]any{"content": "a"})); got == nil {
		t.Fatal("disabled coalescing should emit each delta")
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
	turns, err := b.FromHistory(store)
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

func TestProjectionBuilderHistoryAndLiveOrdinaryShapeMatch(t *testing.T) {
	start := time.Date(2026, 9, 5, 10, 0, 0, 0, time.UTC)
	zero := time.Duration(0)
	live := NewBuilder(BuilderOptions{DeltaFlushInterval: &zero})
	live.OnEvent(testEvent("loop:turn", start, map[string]any{"turn_id": "turn-1", "model": "gpt-test"}))
	live.OnEvent(testEvent("llm:content:delta", start, map[string]any{"content": "hello"}))
	live.OnEvent(testEvent("llm:response:done", start, map[string]any{"content": "hello", "usage": map[string]any{"total_tokens": 3}}))
	liveTurn := live.LatestTurns["root"]
	if liveTurn == nil {
		t.Fatal("live latest turn missing")
	}
	history, err := NewBuilder(BuilderOptions{}).FromHistory([]map[string]any{{
		"id": "turn-1", "kind": "message", "loop_name": "root", "timestamp": "2026-09-05T10:00:00+00:00",
		"message": map[string]any{"role": "assistant", "content": "hello", "_model": "gpt-test", "_usage": map[string]any{"total_tokens": 3}},
	}})
	if err != nil || len(history) != 1 {
		t.Fatalf("history=%#v err=%v", history, err)
	}
	historyTurn := history[0]
	if liveTurn.Status != StatusCompleted || historyTurn.Status != StatusCompleted || liveTurn.Model == nil || historyTurn.Model == nil || *liveTurn.Model != *historyTurn.Model {
		t.Fatalf("live/history identity mismatch: live=%#v history=%#v", *liveTurn, historyTurn)
	}
	// Compare the wire representation rather than Go's dynamic number types;
	// history uses json.Decoder.UseNumber while a live caller may provide ints.
	liveWire, err := json.Marshal(liveTurn)
	if err != nil {
		t.Fatal(err)
	}
	historyWire, err := json.Marshal(historyTurn)
	if err != nil {
		t.Fatal(err)
	}
	var liveMap, historyMap map[string]any
	if err := json.Unmarshal(liveWire, &liveMap); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(historyWire, &historyMap); err != nil {
		t.Fatal(err)
	}
	delete(liveMap, "sequence")
	delete(historyMap, "sequence")
	if !reflect.DeepEqual(liveMap, historyMap) {
		t.Fatalf("live/history ordinary wire mismatch: live=%s history=%s", liveWire, historyWire)
	}
}

func TestProjectionBuilderProjectsContextEntryLiveAndHistory(t *testing.T) {
	entry := map[string]any{
		"id": "ctx-1", "kind": "context", "loop_name": "root",
		"source": map[string]any{"kind": "workspace", "key": "cwd"},
		"data": map[string]any{
			"contribution_name": "工作目录", "order": json.Number("100"),
			"action": "published", "revision": "rev-1",
			"display": map[string]any{"title": "目录", "summary": "当前目录", "sources": []any{"safe"}},
		},
		"message": map[string]any{"role": "system", "content": "诊断内容"},
	}
	b := NewBuilder(BuilderOptions{})
	result := b.OnEvent(testEvent("context:entry", time.Time{}, map[string]any{"entry": entry}))
	turn, ok := result.(TurnProjection)
	if !ok {
		t.Fatalf("live context result=%#v", result)
	}
	if turn.Kind != KindContext || turn.Role != RoleSystem || turn.ContextAction == nil || *turn.ContextAction != ContextPublished || turn.ContextContent != "诊断内容" {
		t.Fatalf("unexpected live context projection=%#v", turn)
	}
	if turn.DurationMS == nil || *turn.DurationMS != 0 {
		t.Fatalf("context duration must match Python zero, got %v", turn.DurationMS)
	}
	if len(turn.Sources) != 1 || turn.Sources[0] != "safe" {
		t.Fatalf("sources not copied=%#v", turn.Sources)
	}
	history, err := NewBuilder(BuilderOptions{}).FromHistory([]map[string]any{entry})
	if err != nil || len(history) != 1 {
		t.Fatalf("history context=%#v err=%v", history, err)
	}
	if history[0].DurationMS == nil || *history[0].DurationMS != 0 {
		t.Fatal("history context duration is not zero")
	}
	if history[0].Kind != KindContext || history[0].TurnID != "ctx-1" || history[0].ContextName == nil || *history[0].ContextName != "工作目录" {
		t.Fatalf("unexpected history context=%#v", history[0])
	}
}

func TestProjectionBuilderRestoresDetachedAnnotationsAfterNativeFold(t *testing.T) {
	entries := []map[string]any{
		{"id": "native-tools", "kind": "message", "loop_name": "root", "message": map[string]any{
			"role": "assistant", "content": "", "tool_calls": []any{map[string]any{
				"id": "call-1", "provider": "native", "function": map[string]any{"name": "Bash", "arguments": "{}"},
			}},
		}},
		{"id": "native-final", "kind": "message", "loop_name": "root", "message": map[string]any{
			"role": "assistant", "content": "完成", "_model": "model-x",
		}},
	}
	store := struct {
		Entries     []map[string]any
		Annotations []map[string]any
	}{Entries: entries, Annotations: []map[string]any{
		{"kind": "turn_timing", "data": map[string]any{"turn_id": "native-tools", "first_token_delivery_ms": json.Number("12.5")}},
		{"kind": "post_chat_followup", "data": map[string]any{
			"assistant_entry_id": "native-final", "recaption": "完成了",
			"suggestions": []any{"下一步", "下一步", ""}, "final_artifacts": []any{map[string]any{"target": "result.md", "label": "结果"}}, "feedback_eligible": true,
		}},
	}}
	turns, err := NewBuilder(BuilderOptions{}).FromHistory(store)
	if err != nil || len(turns) != 1 {
		t.Fatalf("folded turns=%#v err=%v", turns, err)
	}
	turn := turns[0]
	if turn.TurnID != "native-final" || turn.FirstTokenDeliveryMS == nil || *turn.FirstTokenDeliveryMS != 12.5 {
		t.Fatalf("timing alias not restored=%#v", turn)
	}
	if turn.PostChatFollowup == nil || turn.PostChatFollowup.Recaption != "完成了" || len(turn.PostChatFollowup.Suggestions) != 1 {
		t.Fatalf("followup not restored=%#v", turn.PostChatFollowup)
	}
}

func TestProjectionBuilderHistoryStructFallbackHonorsBranchTip(t *testing.T) {
	store := struct{ Entries []map[string]any }{Entries: []map[string]any{
		{"id": "root", "kind": "message", "message": map[string]any{"role": "user", "content": "根"}},
		{"id": "child", "parent_id": "root", "kind": "message", "message": map[string]any{"role": "assistant", "content": "子"}},
		{"id": "other", "parent_id": "root", "kind": "message", "message": map[string]any{"role": "assistant", "content": "另"}},
	}}
	tip := "child"
	turns, err := NewBuilder(BuilderOptions{}).FromHistory(store, &tip)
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
		// Python's history store records non-branch-activating entries in the
		// flat log, but leaves the previous active tip unchanged.
		{Kind: "message", ID: "inactive", ParentID: "root", ActivateBranch: &activateBranch, Message: json.RawMessage(`{"role":"assistant","content":"not active"}`)},
	}}

	turns, err := NewBuilder(BuilderOptions{}).FromHistory(history)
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
	turns, err := NewBuilder(BuilderOptions{}).FromHistory(history)
	if err != nil {
		t.Fatalf("history rebuild err=%v", err)
	}
	if len(turns) != 0 {
		t.Fatalf("rewind to empty branch projected turns=%#v", turns)
	}
}

func TestProjectionBuilderReflectionErrorValueMayBeNonNilable(t *testing.T) {
	// Methods with a non-error second return are tolerated without calling
	// reflect.Value.IsNil on an int (which would panic).
	if _, err := NewBuilder(BuilderOptions{}).FromHistory(nonNilableReflectionStore{}); err != nil {
		t.Fatalf("non-nilable reflection result should not panic/fail: %v", err)
	}
}

func TestProjectionBuilderPreservesNaiveAndExplicitTimestampAwareness(t *testing.T) {
	start := time.Date(2026, 9, 5, 10, 0, 0, 0, time.UTC)
	b := NewBuilder(BuilderOptions{DeltaFlushInterval: durationPtr(0)})
	naive := false
	first := b.OnEvent(Event{Type: "loop:turn", Timestamp: start, TimestampHasZone: &naive, Payload: map[string]any{"turn_id": "naive"}})
	naiveTurn, ok := first.(TurnProjection)
	if !ok || naiveTurn.StartedAt == nil || *naiveTurn.StartedAt != "2026-09-05T10:00:00" {
		t.Fatalf("naive timestamp=%#v", first)
	}
	aware := true
	second := b.OnEvent(Event{Type: "loop:turn", Timestamp: start, TimestampHasZone: &aware, Payload: map[string]any{"turn_id": "aware"}})
	awareTurn, ok := second.(TurnProjection)
	if !ok || awareTurn.StartedAt == nil || *awareTurn.StartedAt != "2026-09-05T10:00:00+00:00" {
		t.Fatalf("aware timestamp=%#v", second)
	}
}

func TestProjectionBuilderRejectsNonFiniteTimingAnnotation(t *testing.T) {
	store := struct {
		Entries     []map[string]any
		Annotations []map[string]any
	}{
		Entries: []map[string]any{{
			"id": "assistant-1", "kind": "message",
			"message": map[string]any{"role": "assistant", "content": "ok"},
		}},
		Annotations: []map[string]any{{
			"kind": "turn_timing",
			"data": map[string]any{"turn_id": "assistant-1", "first_token_delivery_ms": math.NaN()},
		}},
	}
	turns, err := NewBuilder(BuilderOptions{}).FromHistory(store)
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

func TestProjectionBuilderModelTimingComesFromDonePayload(t *testing.T) {
	start := time.Date(2026, 9, 5, 10, 0, 0, 0, time.UTC)
	zero := time.Duration(0)
	b := NewBuilder(BuilderOptions{DeltaFlushInterval: &zero})
	b.OnEvent(testEvent("loop:turn", start, map[string]any{"loop_name": "root", "turn_id": "t1"}))
	// Keep the turn open so the done event syncs instead of finalizing.
	b.OnEvent(testEvent("llm:tool_call:created", start, map[string]any{
		"id": "call-1", "function": map[string]any{"name": "Bash", "arguments": "{}"},
	}))
	result := b.OnEvent(testEvent("llm:response:done", start.Add(time.Second), map[string]any{
		"content":     "done",
		"started_at":  "2026-09-05T10:00:00.250000+00:00",
		"duration_ms": json.Number("1234.4"),
	}))
	turn, ok := result.(PatchEnvelope)
	if !ok {
		t.Fatalf("response done should sync, got %#v", result)
	}
	synced, _ := turn.Data["turn"].(TurnProjection)
	if synced.DurationMS == nil || *synced.DurationMS != 1234 {
		t.Fatalf("payload duration not projected: %#v", synced.DurationMS)
	}
	if synced.StartedAt == nil || *synced.StartedAt != "2026-09-05T10:00:00.250000+00:00" {
		t.Fatalf("payload started_at not projected: %#v", synced.StartedAt)
	}
	// llm:stream:reset clears only the stream metrics; the model span stays.
	reset := b.OnEvent(testEvent("llm:stream:reset", start.Add(2*time.Second), map[string]any{"loop_name": "root"}))
	resetPatch, ok := reset.(PatchEnvelope)
	if !ok {
		t.Fatalf("reset should sync, got %#v", reset)
	}
	after, _ := resetPatch.Data["turn"].(TurnProjection)
	if after.DurationMS == nil || *after.DurationMS != 1234 || after.StartedAt == nil || *after.StartedAt != "2026-09-05T10:00:00.250000+00:00" {
		t.Fatalf("reset must not clear model timing: %#v", after)
	}
}

func TestProjectionBuilderLiveSubagentRunAttachesToParentCall(t *testing.T) {
	start := time.Date(2026, 9, 5, 10, 0, 0, 0, time.UTC)
	zero := time.Duration(0)
	b := NewBuilder(BuilderOptions{DeltaFlushInterval: &zero})
	b.OnEvent(testEvent("loop:turn", start, map[string]any{"loop_name": "root", "turn_id": "t1"}))
	b.OnEvent(testEvent("llm:tool_call:created", start, map[string]any{
		"id": "call-fork", "function": map[string]any{"name": "Agent", "arguments": "{}"},
	}))
	b.OnEvent(testEvent("agent:start", start.Add(time.Second), map[string]any{
		"loop_name": "agent:child", "description": "child", "parent_fork_tool_call_id": "call-fork",
		"run_id": "run-1", "started_at": "2026-09-05T10:00:01.000000+00:00",
	}))
	endResult := b.OnEvent(testEvent("agent:end", start.Add(3*time.Second), map[string]any{
		"loop_name": "agent:child", "ok": true, "parent_fork_tool_call_id": "call-fork",
		"run_duration_ms": 2000, "run_status": "completed",
	}))
	latest := b.LatestTurns["root"]
	if latest == nil || len(latest.ToolCalls) != 1 {
		t.Fatalf("latest turn=%#v", latest)
	}
	runs := latest.ToolCalls[0].SubagentRuns
	if len(runs) != 1 {
		t.Fatalf("subagent runs=%#v", runs)
	}
	run := runs[0]
	if run.RunID != "run-1" || run.Scope != "subagent" || run.LoopID != "agent:child" || run.Status != "completed" {
		t.Fatalf("run=%#v", run)
	}
	if run.StartedAt == nil || *run.StartedAt != "2026-09-05T10:00:01.000000+00:00" || run.DurationMS == nil || *run.DurationMS != 2000 {
		t.Fatalf("run timing=%#v", run)
	}
	foundStatus := false
	endTurn, _ := endResult.(TurnProjection)
	for _, block := range endTurn.Blocks {
		content, ok := block.Content.(map[string]any)
		if !ok || content["notification_type"] != "agent:end" {
			continue
		}
		metadata, _ := content["metadata"].(map[string]any)
		foundStatus = metadata["run_status"] == "completed"
	}
	if !foundStatus {
		t.Fatalf("agent:end run_status missing: %#v", endTurn.Blocks)
	}
}

func TestProjectionBuilderBackgroundFailureNotificationFields(t *testing.T) {
	b := testSequenceBuilder()
	result := b.OnEvent(testEvent("bg:tasks_completed", time.Now(), map[string]any{
		"loop_name": "root", "task_ids": []any{"bg-1"}, "count": 1,
		"tasks": []any{map[string]any{"task_id": "bg-1", "status": "failed", "exit_code": 143}},
	}))
	turn, ok := result.(TurnProjection)
	if !ok || len(turn.Blocks) != 1 {
		t.Fatalf("result=%#v", result)
	}
	content, _ := turn.Blocks[0].Content.(map[string]any)
	metadata, _ := content["metadata"].(map[string]any)
	if content["notification_type"] != "bg:tasks_completed" || content["status"] != "error" ||
		content["title"] != "Background tasks completed (1)" || content["detail"] != "bg-1" ||
		metadata["count"] != 1 || !reflect.DeepEqual(metadata["task_ids"], []any{"bg-1"}) {
		t.Fatalf("notification=%#v", content)
	}
}

func TestProjectionBuilderBackgroundWakeHistoryMarker(t *testing.T) {
	store := struct{ Entries []map[string]any }{Entries: []map[string]any{{
		"id": "wake-1", "kind": "message", "loop_name": "root", "timestamp": "2026-09-30T00:00:00Z",
		"message": map[string]any{"role": "user", "content": "<system-notification>done</system-notification>",
			"_start_reason": "background-completion"},
	}}}
	turns, err := NewBuilder(BuilderOptions{}).FromHistory(store)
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
	store := struct {
		Entries     []map[string]any
		Annotations []map[string]any
	}{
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
	turns, err := NewBuilder(BuilderOptions{}).FromHistory(store)
	if err != nil || len(turns) != 1 {
		t.Fatalf("history=%#v err=%v", turns, err)
	}
	runs := turns[0].ToolCalls[0].SubagentRuns
	// Only the subagent-scope span enters the projection; the chat span is
	// statistics-only.
	if len(runs) != 1 {
		t.Fatalf("runs=%#v", runs)
	}
	if runs[0].RunID != "run-1" || runs[0].LoopID != "agent:child" || runs[0].DurationMS == nil || *runs[0].DurationMS != 250 {
		t.Fatalf("run=%#v", runs[0])
	}
}

func TestProjectionBuilderToolStartedAtLiveAndHistory(t *testing.T) {
	start := time.Date(2026, 9, 5, 10, 0, 0, 0, time.UTC)
	zero := time.Duration(0)
	live := NewBuilder(BuilderOptions{DeltaFlushInterval: &zero})
	live.OnEvent(testEvent("loop:turn", start, map[string]any{"loop_name": "root", "turn_id": "t1"}))
	live.OnEvent(testEvent("llm:tool_call:created", start, map[string]any{
		"id": "call-1", "function": map[string]any{"name": "Bash", "arguments": "{}"},
	}))
	result := live.OnEvent(testEvent("tool:result:done", start.Add(time.Second), map[string]any{
		"tool_call_id": "call-1", "content": `{"ok":true}`, "duration_ms": 5,
		"started_at": "2026-09-05T10:00:00.100000+00:00",
	}))
	liveTurn, ok := result.(TurnProjection)
	if !ok || liveTurn.ToolCalls[0].StartedAt == nil || *liveTurn.ToolCalls[0].StartedAt != "2026-09-05T10:00:00.100000+00:00" {
		t.Fatalf("live tool started_at=%#v", result)
	}
	history, err := NewBuilder(BuilderOptions{}).FromHistory([]map[string]any{
		{"id": "a1", "kind": "message", "loop_name": "root", "message": map[string]any{
			"role": "assistant", "content": "", "tool_calls": []any{map[string]any{
				"id": "call-1", "function": map[string]any{"name": "Bash", "arguments": "{}"},
			}},
		}},
		{"id": "t1", "kind": "message", "loop_name": "root", "message": map[string]any{
			"role": "tool", "tool_call_id": "call-1", "content": `{"ok":true}`,
			"_duration_ms": 5, "_started_at": "2026-09-05T10:00:00.200000+00:00",
		}},
	})
	if err != nil || len(history) != 1 || history[0].ToolCalls[0].StartedAt == nil || *history[0].ToolCalls[0].StartedAt != "2026-09-05T10:00:00.200000+00:00" {
		t.Fatalf("history tool started_at=%#v err=%v", history, err)
	}
}

func TestProjectionBuilderFoldPrefersReportedTimingAndKeepsEarlierDuration(t *testing.T) {
	turns, err := NewBuilder(BuilderOptions{}).FromHistory([]map[string]any{
		{"id": "native-tools", "kind": "message", "loop_name": "root", "message": map[string]any{
			"role": "assistant", "content": "", "_started_at": "2026-09-05T10:00:00.000000+00:00", "_duration_ms": 3000,
			"tool_calls": []any{map[string]any{
				"id": "call-1", "provider": "native", "function": map[string]any{"name": "Bash", "arguments": "{}"},
			}},
		}},
		{"id": "native-final", "kind": "message", "loop_name": "root", "message": map[string]any{
			"role": "assistant", "content": "完成", "_model": "model-x",
			"_started_at": "2026-09-05T10:00:05.000000+00:00",
		}},
	})
	if err != nil || len(turns) != 1 {
		t.Fatalf("folded turns=%#v err=%v", turns, err)
	}
	turn := turns[0]
	// Every entry reports real timing, so the terminal request's start wins —
	// the same value the live reducer keeps from the last llm:response:done.
	if turn.StartedAt == nil || *turn.StartedAt != "2026-09-05T10:00:05.000000+00:00" {
		t.Fatalf("fold must prefer the last reported started_at: %#v", turn.StartedAt)
	}
	// The terminal entry has no measurement, so the earlier real span stays.
	if turn.DurationMS == nil || *turn.DurationMS != 3000 {
		t.Fatalf("fold duration=%#v", turn.DurationMS)
	}
}

func TestProjectionBuilderFoldRejectsPersistenceFallbackStart(t *testing.T) {
	turns, err := NewBuilder(BuilderOptions{}).FromHistory([]map[string]any{
		// Native tool entry carries no producer timing: only the entry
		// persistence timestamp would be available as a fallback.
		{"id": "native-tools", "kind": "message", "loop_name": "root", "timestamp": "2026-09-05T10:00:09.000000+00:00", "message": map[string]any{
			"role": "assistant", "content": "",
			"tool_calls": []any{map[string]any{
				"id": "call-1", "provider": "native", "function": map[string]any{"name": "Bash", "arguments": "{}"},
			}},
		}},
		{"id": "native-final", "kind": "message", "loop_name": "root", "message": map[string]any{
			"role": "assistant", "content": "完成", "_model": "model-x",
			"_started_at": "2026-09-05T10:00:00.250000+00:00", "_duration_ms": 1800,
		}},
	})
	if err != nil || len(turns) != 1 {
		t.Fatalf("folded turns=%#v err=%v", turns, err)
	}
	turn := turns[0]
	// The bookkeeping timestamp of the first entry must not pin the folded turn.
	if turn.StartedAt == nil || *turn.StartedAt != "2026-09-05T10:00:00.250000+00:00" {
		t.Fatalf("fold must use the reported start, got %#v", turn.StartedAt)
	}
	if !turns[0].HasReportedTiming {
		t.Fatalf("folded turn must be marked as producer-reported: %#v", turns[0])
	}
}

func TestBackgroundWakeHistoryNotice(t *testing.T) {
	for _, reason := range []string{"user", "background", "background-completion"} {
		t.Run(reason, func(t *testing.T) {
			turns, err := NewBuilder(BuilderOptions{}).FromHistory([]map[string]any{{
				"id": "wake", "kind": "message", "loop_name": "root",
				"message": map[string]any{"role": "user", "content": "<system-notification>任务已结束</system-notification>", "_start_reason": reason},
			}})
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

func TestRunControlRecordsDoNotConsumeTurnSequence(t *testing.T) {
	message := map[string]any{"id": "m1", "kind": "message", "loop_name": "root", "log_seq": uint64(1), "message": map[string]any{"role": "user", "content": "hi"}}
	controls := []map[string]any{
		{"kind": "run_start", "log_seq": uint64(2), "run_id": "r1"},
		{"kind": "step_start", "log_seq": uint64(3), "step_index": 1},
		{"kind": "step_end", "log_seq": uint64(4), "step_index": 1},
		{"kind": "loop_started", "log_seq": uint64(5), "loop_name": "child"},
		{"kind": "loop_ended", "log_seq": uint64(6), "loop_name": "child"},
		{"kind": "run_end", "log_seq": uint64(7), "status": "completed"},
		{"kind": "truncate", "log_seq": uint64(8), "epoch": 1},
	}
	base, err := NewBuilder(BuilderOptions{}).FromHistory([]map[string]any{message})
	if err != nil {
		t.Fatal(err)
	}
	withControls := append([]map[string]any{message}, controls...)
	got, err := NewBuilder(BuilderOptions{}).FromHistory(withControls)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(base, got) {
		t.Fatalf("control records changed history turns: base=%#v got=%#v", base, got)
	}
	live := NewBuilder(BuilderOptions{})
	for _, control := range controls {
		kind := control["kind"].(string)
		if result := live.OnEvent(testEvent(kind, time.Time{}, control)); result != nil {
			t.Fatalf("control %s produced live turn: %#v", kind, result)
		}
	}
}
