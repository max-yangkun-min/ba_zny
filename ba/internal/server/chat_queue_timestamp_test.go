package server

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/socketiogateway"
)

func TestQueuedInputPreservesFrozenReceptionTimeWhileRemainingEditable(t *testing.T) {
	d, writes := dispatchFixture(t)
	ctx := context.Background()
	var capturedPrepare map[string]any
	d.prepare = func(_ context.Context, in, out any) error {
		capturedPrepare = in.(map[string]any)
		var opts map[string]any
		if rawOpts, ok := capturedPrepare["options"].(json.RawMessage); ok {
			_ = json.Unmarshal(rawOpts, &opts)
		}
		data, err := json.Marshal(map[string]any{
			"input": map[string]any{
				"message":           capturedPrepare["message"],
				"command_id":        capturedPrepare["command_id"],
				"client_request_id": capturedPrepare["client_request_id"],
				"input_kind":        opts["input_kind"],
				"received_at":       opts["received_at"],
				"time_zone":         opts["time_zone"],
			},
		})
		if err != nil {
			return err
		}
		return json.Unmarshal(data, out)
	}

	reqID := "midnight-req"
	snapshot, err := d.business.enqueue(ctx, "s1", "今天最后一个问题", &reqID, nil)
	if err != nil {
		t.Fatal(err)
	}
	item := snapshot.Items[0]
	if err := saveQueueInputMeta(d.business.workspace, "s1", item.ID, queueInputMeta{
		InputKind:  "user",
		ReceivedAt: "2026-11-12T23:59:58+08:00",
		TimeZone:   "Asia/Shanghai",
	}); err != nil {
		t.Fatal(err)
	}
	// Editing text while queued must succeed and keep the original frozen reception time.
	updated, err := d.business.store.Update(ctx, "s1", item.ID, "今天最后一个问题（补充）", item.Version)
	if err != nil {
		t.Fatalf("expected queued item to stay editable: %v", err)
	}
	if updated.Items[0].Content != "今天最后一个问题（补充）" {
		t.Fatalf("unexpected updated content: %+v", updated.Items[0])
	}

	if err := d.scan(ctx); err != nil {
		t.Fatal(err)
	}
	runs := pendingQueueRuns(t, writes.Queue)
	if len(runs) != 1 || runs[0].Input == nil {
		t.Fatalf("runs=%+v", runs)
	}
	if runs[0].Input.ReceivedAt != "2026-11-12T23:59:58+08:00" || runs[0].Input.TimeZone != "Asia/Shanghai" {
		t.Fatalf("frozen reception time lost on next-turn dispatch: %+v", runs[0].Input)
	}
}

func TestQueueDeliverForwardsFrozenReceptionTimeToAppendInputCommand(t *testing.T) {
	c, _ := finalizationFixture(t)
	createChatQueueTables(t, c.DB)
	store := chatqueue.Store{DB: c.DB}
	workspace := t.TempDir()
	ctx := context.Background()
	snapshot, err := store.Enqueue(ctx, "s1", "steer while running", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	item := snapshot.Items[0]
	if err := saveQueueInputMeta(workspace, "s1", item.ID, queueInputMeta{
		InputKind:  "external_event",
		ReceivedAt: "2026-11-12T09:11:14+08:00",
		TimeZone:   "Asia/Shanghai",
	}); err != nil {
		t.Fatal(err)
	}
	var gotPayload map[string]any
	q := queueBusiness{
		store:     store,
		workspace: workspace,
		control: func(context.Context, string) (runnerControlState, error) {
			return runnerControlState{RunID: "r1", Source: "runner", Status: "running"}, nil
		},
		reconcile: func(context.Context, string) error { return nil },
		command: func(_ context.Context, _ string, cmd runner.Command) error {
			return json.Unmarshal(cmd.Payload, &gotPayload)
		},
	}
	if _, err := q.deliver(ctx, "s1", item.ID, item.Version); err != nil {
		t.Fatal(err)
	}
	if gotPayload["received_at"] != "2026-11-12T09:11:14+08:00" ||
		gotPayload["time_zone"] != "Asia/Shanghai" ||
		gotPayload["input_kind"] != "external_event" {
		t.Fatalf("AppendInput command missing frozen time metadata: %+v", gotPayload)
	}
}

func TestIdempotentRetryPreservesOriginalReceptionMeta(t *testing.T) {
	d, writes := dispatchFixture(t)
	ctx := context.Background()
	d.prepare = func(_ context.Context, in, out any) error {
		captured := in.(map[string]any)
		var opts map[string]any
		if rawOpts, ok := captured["options"].(json.RawMessage); ok {
			_ = json.Unmarshal(rawOpts, &opts)
		}
		data, err := json.Marshal(map[string]any{
			"input": map[string]any{
				"message":           captured["message"],
				"command_id":        captured["command_id"],
				"client_request_id": captured["client_request_id"],
				"input_kind":        opts["input_kind"],
				"received_at":       opts["received_at"],
				"time_zone":         opts["time_zone"],
			},
		})
		if err != nil {
			return err
		}
		return json.Unmarshal(data, out)
	}

	reqID := "retry-across-midnight"
	snapshot, err := d.business.enqueue(ctx, "s1", "今天帮我查一下日报", &reqID, nil)
	if err != nil {
		t.Fatal(err)
	}
	item := snapshot.Items[0]
	if err := saveQueueInputMeta(d.business.workspace, "s1", item.ID, queueInputMeta{
		InputKind:  "user",
		ReceivedAt: "2026-11-12T15:59:58Z",
		TimeZone:   "Asia/Shanghai",
	}); err != nil {
		t.Fatal(err)
	}

	// Simulate an idempotent retry after midnight where client omitted received_at
	// and extractPayloadInputMeta sampled a newer server timestamp.
	dedupSnapshot, err := d.business.enqueue(ctx, "s1", "今天帮我查一下日报", &reqID, nil)
	if err != nil {
		t.Fatal(err)
	}
	dedupID := queuedItemID(dedupSnapshot, &reqID)
	if dedupID != item.ID {
		t.Fatalf("expected deduplicated item ID %q, got %q", item.ID, dedupID)
	}
	if err := saveQueueInputMeta(d.business.workspace, "s1", dedupID, queueInputMeta{
		ReceivedAt: "2026-11-12T16:00:07Z",
	}); err != nil {
		t.Fatal(err)
	}

	// Also verify queuedItemID never falls through to an unrelated item when a
	// consumed request_id is retried while another item sits in the queue.
	consumedReq := "already-consumed-req"
	if got := queuedItemID(dedupSnapshot, &consumedReq); got != "" {
		t.Fatalf("expected empty itemID for absent request_id, got %q", got)
	}

	if err := d.scan(ctx); err != nil {
		t.Fatal(err)
	}
	runs := pendingQueueRuns(t, writes.Queue)
	if len(runs) != 1 || runs[0].Input == nil {
		t.Fatalf("runs=%+v", runs)
	}
	if runs[0].Input.ReceivedAt != "2026-11-12T15:59:58Z" ||
		runs[0].Input.TimeZone != "Asia/Shanghai" ||
		runs[0].Input.InputKind != "user" {
		t.Fatalf("idempotent retry overwrote original reception metadata: %+v", runs[0].Input)
	}
}

func TestChatSendChildAnswerPersistsAndPreservesFrozenReceptionTime(t *testing.T) {
	c, d := chatRuntimeFixture(t)
	ctx := context.Background()

	writer, err := sessions.OpenWriter(d.business.workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	start, _ := sessions.RunStartEntry("paused-child", json.RawMessage(`{"branch_tip":""}`))
	parentFork := sessions.Entry{
		Kind: "message", ID: "fork-msg", LoopName: "root",
		Message: json.RawMessage(`{"role":"assistant","tool_calls":[{"id":"fork-1","type":"function","function":{"name":"Agent","arguments":"{}"}}]}`),
	}
	loopStart := sessions.Entry{
		Kind: "loop_started", LoopName: "agent:child",
		Extra: map[string]json.RawMessage{"loop_spec": json.RawMessage(`{"parent_tool_call_id":"fork-1"}`)},
	}
	childQuestion := sessions.Entry{
		Kind: "message", ID: "child-q-msg", ParentID: "fork-msg", LoopName: "agent:child",
		Message: json.RawMessage(`{"role":"assistant","tool_calls":[{"id":"q-child","type":"function","function":{"name":"AskUserQuestion","arguments":"{}"}}]}`),
	}
	childPause := sessions.Entry{
		Kind: "child_pause", LoopName: "root",
		Extra: map[string]json.RawMessage{
			"parent_tip": json.RawMessage(`"fork-msg"`),
			"data": json.RawMessage(`{"child_loop_name":"agent:child","child_pause_tool_call_id":"q-child","parent_fork_tool_call_id":"fork-1","pause_tool_data":{"tool_call_id":"q-child","source_loop":{"name":"agent:child"}}}`),
		},
	}
	end, _ := sessions.RunEndEntry("paused-child", sessions.RunOutcome{
		Status: "waiting_for_input", FinishReason: "paused",
		PauseToolData: json.RawMessage(`{"tool_call_id":"q-child","source_loop":{"name":"agent:child"}}`),
	})
	for _, entry := range []sessions.Entry{start, parentFork, loopStart, childQuestion, childPause, end} {
		if _, err := writer.Append(ctx, entry); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	c.history = func(_ context.Context, sid string) (sessions.History, error) {
		return sessions.ReadRootHistoryAt(d.business.workspace, sid)
	}
	c.business.control = func(context.Context, string) (runnerControlState, error) {
		return runnerControlState{Status: "waiting_for_input", RunID: "paused-child", Source: "history"}, nil
	}

	payload := map[string]any{
		"session_id":        "s1",
		"client_request_id": "pa-child-answer",
		"message":           "今天（11月13日）的统计口径",
		"received_at":       "2026-11-12T16:05:00Z",
		"time_zone":         "Asia/Shanghai",
		"askuser_answer": map[string]any{
			"tool_call_id": "q-child",
			"answer":       "今天（11月13日）的统计口径",
		},
	}
	value, err := c.handlers()["chat:send"](ctx, socketiogateway.Identity{UserID: "u"}, []any{payload})
	if err != nil {
		t.Fatal(err)
	}
	value, err = value.(socketiogateway.PendingBusiness).Wait()
	if err != nil || value.(map[string]any)["status"] != "accepted" {
		t.Fatalf("send child answer: %+v %v", value, err)
	}

	history, err := sessions.ReadRootHistoryAt(d.business.workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	last := history.Entries[len(history.Entries)-1]
	if last.Kind != "ask_user_answer" || last.LoopName != "agent:child" {
		t.Fatalf("unexpected durable answer entry: %+v", last)
	}
	var gotReceivedAt, gotTimeZone string
	_ = json.Unmarshal(last.Extra["received_at"], &gotReceivedAt)
	_ = json.Unmarshal(last.Extra["time_zone"], &gotTimeZone)
	if gotReceivedAt != "2026-11-12T16:05:00Z" || gotTimeZone != "Asia/Shanghai" {
		t.Fatalf("durable ask_user_answer lost frozen time metadata: received_at=%q time_zone=%q", gotReceivedAt, gotTimeZone)
	}

	// Idempotent PrepareRunnerAnswerWithMeta retry with a later timestamp must retain original reception time.
	resume := true
	retryReceipt, err := PrepareRunnerAnswerWithMeta(
		ctx, d.business.workspace, d.queue, "s1", "u", "q-child",
		map[string]any{"tool_call_id": "q-child", "answer": "今天（11月13日）的统计口径"},
		"later-retry-run", &resume,
		AnswerReceptionMeta{ReceivedAt: "2026-11-13T08:00:00Z", TimeZone: "UTC"},
	)
	if err != nil {
		t.Fatal(err)
	}
	if retryReceipt.ReceivedAt != "2026-11-12T16:05:00Z" || retryReceipt.TimeZone != "Asia/Shanghai" {
		t.Fatalf("retry receipt overwrote frozen reception time: %+v", retryReceipt)
	}

	runs := pendingQueueRuns(t, d.queue)
	if len(runs) != 1 || runs[0].Input == nil {
		t.Fatalf("runs=%+v", runs)
	}
	if runs[0].Input.ReceivedAt != "2026-11-12T16:05:00Z" || runs[0].Input.TimeZone != "Asia/Shanghai" {
		t.Fatalf("submitted run lost frozen reception time: %+v", runs[0].Input)
	}
}
