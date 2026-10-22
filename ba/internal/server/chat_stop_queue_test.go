package server

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

func TestStopCurrentRunAutomaticallyDispatchesNextInputInOrder(t *testing.T) {
	d, writes := dispatchFixture(t)
	ctx := context.Background()
	d.business.control = func(ctx context.Context, sid string) (runnerControlState, error) {
		history, err := d.history(ctx, sid)
		state := runnerControlState{Source: "runner", AdmissionLogSeq: sessions.AdmissionLogSeq(history)}
		if entry := sessions.ActiveBusinessRun(history); entry != nil {
			_ = json.Unmarshal(entry.Extra["run_id"], &state.RunID)
			state.Status = sessions.BusinessRunStatus(*entry)
		}
		return state, err
	}
	writer, err := writes.Open(ctx, "s1")
	if err != nil {
		t.Fatal(err)
	}
	start, _ := sessions.RunStartEntry("current", json.RawMessage(`{"mode":"executing"}`))
	if _, err := writer.Append(ctx, start); err != nil {
		t.Fatal(err)
	}
	writer.Close()
	for _, text := range []string{"next input", "last input"} {
		if _, err := d.business.store.Enqueue(ctx, "s1", text, nil, nil); err != nil {
			t.Fatal(err)
		}
	}
	if err := d.scan(ctx); err != nil {
		t.Fatal(err)
	}
	if len(pendingQueueRuns(t, d.queue)) != 0 {
		t.Fatal("queued input started before the current run ended")
	}
	runtime := &chatRuntime{business: d.business, queue: d.queue}
	if _, err := runtime.stop(ctx, "s1", ""); err != nil {
		t.Fatal(err)
	}
	commands, err := d.queue.ReadCommandsAfter(ctx, "s1", "0")
	if err != nil || len(commands) != 1 || commands[0].Command.Kind != "StopRun" || !strings.Contains(string(commands[0].Command.Payload), `"current"`) {
		t.Fatalf("stop targeted queued work: %+v %v", commands, err)
	}
	writer, err = writes.Open(ctx, "s1")
	if err != nil {
		t.Fatal(err)
	}
	end, _ := sessions.RunEndEntry("current", sessions.RunOutcome{Status: "interrupted", FinishReason: "user_stop"})
	if _, err := writer.Append(ctx, end); err != nil {
		t.Fatal(err)
	}
	writer.Close()
	if err := d.scan(ctx); err != nil {
		t.Fatal(err)
	}
	if err := d.scan(ctx); err != nil {
		t.Fatal(err)
	}
	runs := pendingQueueRuns(t, d.queue)
	if len(runs) != 1 || string(runs[0].Input.Message) != `"next input"` {
		t.Fatalf("next input was not dispatched exactly once: %+v", runs)
	}
	snapshot, err := d.business.store.Snapshot(ctx, "s1")
	if err != nil || snapshot.Paused || len(snapshot.Items) != 1 || snapshot.Items[0].Content != "last input" {
		t.Fatalf("remaining queue lost its order: %+v %v", snapshot, err)
	}
}

func TestStopClaimedRunBeforeStartPreservesPendingInput(t *testing.T) {
	c, d := chatRuntimeFixture(t)
	ctx := context.Background()
	for _, text := range []string{"current input", "next input"} {
		if _, err := c.business.store.Enqueue(ctx, "s1", text, nil, nil); err != nil {
			t.Fatal(err)
		}
	}
	current, err := c.business.store.Claim(ctx, "s1")
	if err != nil || current == nil || current.ExecutionID == nil {
		t.Fatalf("current=%+v err=%v", current, err)
	}
	c.business.control = func(context.Context, string) (runnerControlState, error) {
		return runnerControlState{Source: "runner", Status: "created"}, nil
	}
	if _, err := c.stop(ctx, "s1", ""); err != nil {
		t.Fatal(err)
	}
	commands, err := d.queue.ReadCommandsAfter(ctx, "s1", "0")
	if err != nil || len(commands) != 1 || !strings.Contains(string(commands[0].Command.Payload), *current.ExecutionID) {
		t.Fatalf("claimed current run escaped stop: %+v %v", commands, err)
	}
	snapshot, err := c.business.store.Snapshot(ctx, "s1")
	if err != nil || snapshot.Paused || len(snapshot.Items) != 1 || snapshot.Items[0].Content != "next input" {
		t.Fatalf("stop affected next input: %+v %v", snapshot, err)
	}
}
