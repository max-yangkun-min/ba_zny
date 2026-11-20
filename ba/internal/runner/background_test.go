package runner

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/redis/go-redis/v9"
)

func backgroundFileFixture(t *testing.T) (string, BackgroundTask) {
	t.Helper()
	workspace := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, "s1", ".blade", "history"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, "s1", "workspace"), 0700); err != nil {
		t.Fatal(err)
	}
	writer, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := writer.Append(context.Background(), sessions.Entry{Kind: "message", ID: "user-1", LoopName: "root",
		Message: json.RawMessage(`{"role":"user","content":"start task"}`)}); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(t.TempDir(), "bg_logs")
	if err := os.MkdirAll(filepath.Join(root, "bg-123"), 0700); err != nil {
		t.Fatal(err)
	}
	meta, _ := json.Marshal(map[string]any{"id": "bg-123", "run_nonce": "nonce", "command": "date", "created_at": 100.0})
	if err := os.WriteFile(filepath.Join(root, "bg-123", "meta.json"), meta, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "bg-123", "result.json"), []byte(`{"run_nonce":"nonce","exit_code":0,"ended_at":110}`), 0600); err != nil {
		t.Fatal(err)
	}
	task := BackgroundTask{SessionID: "s1", UserID: "alice", TaskID: "bg-123", RunNonce: "nonce",
		HostRoot: root, ContainerRoot: "/var/blade/bg", Command: "date", Description: "check time", CreatedAt: 100}
	if err := RegisterBackgroundTask(workspace, task); err != nil {
		t.Fatal(err)
	}
	return workspace, task
}

func backgroundFixture(t *testing.T) (string, Redis, BackgroundTask) {
	t.Helper()
	workspace, task := backgroundFileFixture(t)
	server, err := miniredis.Run()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(server.Close)
	client := redis.NewClient(&redis.Options{Addr: server.Addr()})
	t.Cleanup(func() { _ = client.Close() })
	queue := Redis{Client: client}
	if err := queue.Init(context.Background()); err != nil {
		t.Fatal(err)
	}
	return workspace, queue, task
}

func TestBackgroundClaimWritesInputBeforeNotificationMarker(t *testing.T) {
	workspace, queue, task := backgroundFixture(t)
	ctx := context.Background()
	if err := queue.ScanBackground(ctx, workspace); err != nil {
		t.Fatal(err)
	}
	claims, err := queue.ClaimNew(ctx, "runner-1", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claims=%v err=%v", claims, err)
	}
	if claims[0].Request.RunID != BackgroundRunID(task) {
		t.Fatalf("run ID=%q", claims[0].Request.RunID)
	}
	handle, err := queue.StartClaim(ctx, workspace, "runner-1", 2, claims[0], json.RawMessage(`{"model":"test"}`))
	if err != nil || handle == nil {
		t.Fatalf("handle=%v err=%v", handle, err)
	}
	entries, err := handle.Entries()
	if err != nil {
		t.Fatal(err)
	}
	var start, input uint64
	for _, entry := range entries {
		if entry.Kind == "run_start" {
			start = entry.LogSeq
		}
		if entry.Kind == "message" && backgroundInputPresent([]sessions.Entry{entry}, BackgroundNotificationID(task)) {
			input = entry.LogSeq
		}
	}
	if start == 0 || input <= start {
		t.Fatalf("run_start=%d notification=%d", start, input)
	}
	if _, err := os.Stat(filepath.Join(task.HostRoot, task.TaskID, "notified")); err != nil {
		t.Fatal(err)
	}
	if err := handle.Close(ctx); err != nil {
		t.Fatal(err)
	}
}

func TestBackgroundCompletionEventCarriesPublicSnapshotFields(t *testing.T) {
	workspace, queue, task := backgroundFixture(t)
	logPath := filepath.Join(task.HostRoot, task.TaskID, "combined.log")
	if err := os.WriteFile(logPath, []byte("first\nsecond\n"), 0600); err != nil {
		t.Fatal(err)
	}
	writer, err := sessions.OpenWriter(workspace, "s1", queue.Publisher("s1"))
	if err != nil {
		t.Fatal(err)
	}
	entry, err := appendTaskInput(context.Background(), writer, workspace, task)
	if err != nil || entry == nil {
		t.Fatalf("background input=%+v err=%v", entry, err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	stream, err := queue.Client.XRange(context.Background(), "sess:{s1}:evt", "-", "+").Result()
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range stream {
		encoded, _ := item.Values["payload"].(string)
		var published Event
		if json.Unmarshal([]byte(encoded), &published) == nil && published.Kind == "bg:tasks_completed" {
			t.Fatal("background completion bypassed durable wake input")
		}
	}
	encoded, _ := json.Marshal(entry)
	var record map[string]any
	if err := json.Unmarshal(encoded, &record); err != nil {
		t.Fatal(err)
	}
	events := projections.EventsFromRecord(record)
	if len(events) != 1 || events[0].Type != "bg:tasks_completed" {
		t.Fatalf("events=%+v", events)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	var historical []projections.Event
	for _, written := range history.ActiveBranchEntries() {
		raw, err := json.Marshal(written)
		if err != nil {
			t.Fatal(err)
		}
		var record map[string]any
		if err := json.Unmarshal(raw, &record); err != nil {
			t.Fatal(err)
		}
		for _, event := range projections.EventsFromRecord(record) {
			if event.Type == "bg:tasks_completed" {
				historical = append(historical, event)
			}
		}
	}
	if len(historical) != 1 {
		t.Fatalf("historical notifications=%+v", historical)
	}
	liveWire, _ := json.Marshal(events[0])
	historyWire, _ := json.Marshal(historical[0])
	if string(liveWire) != string(historyWire) {
		t.Fatalf("background live=%s history=%s", liveWire, historyWire)
	}
	var payload struct {
		LoopName string           `json:"loop_name"`
		TaskIDs  []string         `json:"task_ids"`
		Count    int              `json:"count"`
		Tasks    []map[string]any `json:"tasks"`
	}
	eventPayload, _ := json.Marshal(events[0].Payload)
	if err := json.Unmarshal(eventPayload, &payload); err != nil {
		t.Fatal(err)
	}
	if payload.LoopName != "root" || len(payload.TaskIDs) != 1 || payload.TaskIDs[0] != task.TaskID || payload.Count != 1 || len(payload.Tasks) != 1 {
		t.Fatalf("notification=%+v", payload)
	}
	public := payload.Tasks[0]
	for field, want := range map[string]any{
		"id": task.TaskID, "task_id": task.TaskID, "command": task.Command,
		"description": task.Description, "status": "succeeded", "started_at": float64(100),
		"finished_at": float64(110), "elapsed_seconds": float64(10),
		"log_path": "/var/blade/bg/bg-123/combined.log", "output_lines_count": float64(2),
	} {
		if public[field] != want {
			t.Fatalf("%s=%v want %v", field, public[field], want)
		}
	}
	if public["owner"] != nil || public["failure_reason"] != nil || public["exit_code"] != float64(0) {
		t.Fatalf("null/status fields=%v", public)
	}
	preview, _ := public["output_preview"].([]any)
	if len(preview) != 2 || preview[0] != "first" || preview[1] != "second" {
		t.Fatalf("preview=%v", preview)
	}
}

func TestBackgroundBudgetKillIsReportedAsFailed(t *testing.T) {
	_, _, task := backgroundFixture(t)
	dir := filepath.Join(task.HostRoot, task.TaskID)
	if err := os.Remove(filepath.Join(dir, "result.json")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "stop_request.json"), []byte(`{"reason":"log_budget"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "result.synthesized.json"), []byte(`{"run_nonce":"nonce","exit_code":null,"synthesized":true,"synthesized_reason":"killed_before_result","ended_at":120}`), 0600); err != nil {
		t.Fatal(err)
	}
	completion, ready, err := CheckBackgroundTask(task)
	if err != nil || !ready || completion.Status != "failed" || completion.FailureReason != "log_budget_exceeded" {
		t.Fatalf("completion=%+v ready=%v err=%v", completion, ready, err)
	}
}

func TestCancelledTaskIsConsumedByRunningLoopWithoutAutoWake(t *testing.T) {
	workspace, queue, task := backgroundFixture(t)
	dir := filepath.Join(task.HostRoot, task.TaskID)
	if err := os.WriteFile(filepath.Join(dir, "stop_request.json"), []byte(`{"reason":"user_stop"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "result.json"), []byte(`{"run_nonce":"nonce","exit_code":143,"signal_forwarded":true}`), 0600); err != nil {
		t.Fatal(err)
	}
	completion, ready, err := CheckBackgroundTask(task)
	if err != nil || !ready || completion.Status != "cancelled" {
		t.Fatalf("completion=%+v ready=%v err=%v", completion, ready, err)
	}
	ctx := context.Background()
	if err := queue.ScanBackground(ctx, workspace); err != nil {
		t.Fatal(err)
	}
	claims, err := queue.ClaimNew(ctx, "runner-1", 1)
	if err != nil || len(claims) != 0 {
		t.Fatalf("cancelled task woke a run: %v %v", claims, err)
	}
	_, err = queue.SubmitRun(ctx, RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"})
	if err != nil {
		t.Fatal(err)
	}
	claims, err = queue.ClaimNew(ctx, "runner-1", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claim=%v err=%v", claims, err)
	}
	handle, err := queue.StartClaim(ctx, workspace, "runner-1", 2, claims[0], json.RawMessage(`{"model":"test"}`))
	if err != nil {
		t.Fatal(err)
	}
	notices, err := handle.TakeBackgroundNotifications(ctx, workspace, "s1")
	if err != nil || len(notices) != 1 || !strings.Contains(string(notices[0].Message), "cancelled") {
		t.Fatalf("notices=%v err=%v", notices, err)
	}
	if err := handle.Close(ctx); err != nil {
		t.Fatal(err)
	}
}

func TestBackgroundWakeWaitsForQuestionAnswer(t *testing.T) {
	workspace, queue, task := backgroundFixture(t)
	ctx := context.Background()
	if err := queue.ScanBackground(ctx, workspace); err != nil {
		t.Fatal(err)
	}
	writer, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	start, _ := sessions.RunStartEntry("question-run", json.RawMessage(`{"model":"test"}`))
	end, _ := sessions.RunEndEntry("question-run", sessions.RunOutcome{Status: "waiting_for_input"})
	compactStart, _ := sessions.RunStartEntry("compact", json.RawMessage(`{"start_reason":"manual-compaction"}`))
	compactEnd, _ := sessions.RunEndEntry("compact", sessions.RunOutcome{Status: "completed", CompactionRun: true})
	ask := sessions.Entry{Kind: "message", ID: "ask-1", ParentID: "user-1", LoopName: "root",
		Message: json.RawMessage(`{"role":"assistant","content":"which option?"}`)}
	for _, entry := range []sessions.Entry{start, ask, end, compactStart, compactEnd} {
		if _, err := writer.Append(ctx, entry); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	claims, err := queue.ClaimNew(ctx, "runner-1", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claims=%v err=%v", claims, err)
	}
	handle, err := queue.StartClaim(ctx, workspace, "runner-1", 2, claims[0], json.RawMessage(`{"model":"test"}`))
	if err != nil || handle != nil {
		t.Fatalf("handle=%v err=%v", handle, err)
	}
	entries, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	if backgroundInputPresent(entries, BackgroundNotificationID(task)) {
		t.Fatal("wake input written before answer")
	}
	if _, err := os.Stat(filepath.Join(task.HostRoot, task.TaskID, "notified")); !os.IsNotExist(err) {
		t.Fatalf("task marked notified before answer: %v", err)
	}
}

func TestMissingBackgroundDirectoryEndsStartedRun(t *testing.T) {
	workspace, queue, task := backgroundFixture(t)
	ctx := context.Background()
	if err := queue.ScanBackground(ctx, workspace); err != nil {
		t.Fatal(err)
	}
	claims, err := queue.ClaimNew(ctx, "runner-1", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claims=%v err=%v", claims, err)
	}
	if err := os.RemoveAll(filepath.Join(task.HostRoot, task.TaskID)); err != nil {
		t.Fatal(err)
	}
	handle, err := queue.StartClaim(ctx, workspace, "runner-1", 2, claims[0], json.RawMessage(`{"model":"test"}`))
	if err != nil || handle != nil {
		t.Fatalf("handle=%v err=%v", handle, err)
	}
	entries, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	started, ended := runState(entries, BackgroundRunID(task))
	if !started || !ended {
		t.Fatalf("notification run not settled: start=%v end=%v", started, ended)
	}
	if _, err := ReadBackgroundTask(workspace, "s1", task.TaskID); !os.IsNotExist(err) {
		t.Fatalf("stale index not removed: %v", err)
	}
}

func TestNotifiedBackgroundTasksRetainLatestFifty(t *testing.T) {
	workspace, _, original := backgroundFixture(t)
	for i := 0; i < 51; i++ {
		id := fmt.Sprintf("task-%02d", i)
		dir := filepath.Join(original.HostRoot, id)
		if err := os.Mkdir(dir, 0700); err != nil {
			t.Fatal(err)
		}
		task := original
		task.TaskID = id
		if err := RegisterBackgroundTask(workspace, task); err != nil {
			t.Fatal(err)
		}
		if err := MarkBackgroundNotified(workspace, task); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := os.Stat(filepath.Join(original.HostRoot, "task-00")); !os.IsNotExist(err) {
		t.Fatalf("old notified directory retained: %v", err)
	}
	if _, err := ReadBackgroundTask(workspace, "s1", "task-00"); !os.IsNotExist(err) {
		t.Fatalf("old index retained: %v", err)
	}
	if _, err := os.Stat(filepath.Join(original.HostRoot, "task-50")); err != nil {
		t.Fatal(err)
	}
}

func TestBackgroundDuplicateRepairsMissingInputWithoutNewRun(t *testing.T) {
	workspace, queue, task := backgroundFixture(t)
	ctx := context.Background()
	writer, err := sessions.OpenWriter(workspace, task.SessionID, nil)
	if err != nil {
		t.Fatal(err)
	}
	start, _ := sessions.RunStartEntry(BackgroundRunID(task), json.RawMessage(`{"model":"test"}`))
	if _, err := writer.Append(ctx, start); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err := queue.ScanBackground(ctx, workspace); err != nil {
		t.Fatal(err)
	}
	claims, err := queue.ClaimNew(ctx, "runner-1", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claims=%v err=%v", claims, err)
	}
	handle, err := queue.StartClaim(ctx, workspace, "runner-1", 2, claims[0], json.RawMessage(`{"model":"test"}`))
	if err != nil || handle != nil {
		t.Fatalf("duplicate started handle=%v err=%v", handle, err)
	}
	entries, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	var starts, inputs int
	for _, entry := range entries {
		if entry.Kind == "run_start" {
			starts++
		}
		if backgroundInputPresent([]sessions.Entry{entry}, BackgroundNotificationID(task)) {
			inputs++
		}
	}
	if starts != 1 || inputs != 1 {
		t.Fatalf("starts=%d inputs=%d", starts, inputs)
	}
	if _, err := os.Stat(filepath.Join(task.HostRoot, task.TaskID, "notified")); err != nil {
		t.Fatal(err)
	}
}

func TestBackgroundScannerSkipsOwnedSession(t *testing.T) {
	workspace, queue, task := backgroundFixture(t)
	ctx := context.Background()
	writer, err := sessions.OpenWriter(workspace, task.SessionID, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := queue.ScanBackground(ctx, workspace); err != nil {
		t.Fatal(err)
	}
	claims, err := queue.ClaimNew(ctx, "runner-1", 1)
	if err != nil || len(claims) != 0 {
		t.Fatalf("expected no queued wake while owner holds lock, got %v, %v", claims, err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err := queue.ScanBackground(ctx, workspace); err != nil {
		t.Fatal(err)
	}
	claims, err = queue.ClaimNew(ctx, "runner-1", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claims=%v err=%v", claims, err)
	}
}

func TestQueuedWakeIsSkippedAfterUserRunDeliversNotification(t *testing.T) {
	workspace, queue, task := backgroundFixture(t)
	ctx := context.Background()
	if err := queue.ScanBackground(ctx, workspace); err != nil {
		t.Fatal(err)
	}
	writer, err := sessions.OpenWriter(workspace, task.SessionID, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := appendTaskInput(ctx, writer, workspace, task); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	claims, err := queue.ClaimNew(ctx, "runner-1", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claims=%v err=%v", claims, err)
	}
	handle, err := queue.StartClaim(ctx, workspace, "runner-1", 2, claims[0], json.RawMessage(`{"model":"test"}`))
	if err != nil || handle != nil {
		t.Fatalf("queued wake started after user delivery: handle=%v err=%v", handle, err)
	}
	entries, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if entry.Kind == "run_start" {
			t.Fatal("background run started after user delivered completion")
		}
	}
}

func TestBackgroundStartFailureWakesWithPersistedVerdict(t *testing.T) {
	workspace, queue, task := backgroundFixture(t)
	if err := os.Remove(filepath.Join(task.HostRoot, task.TaskID, "result.json")); err != nil {
		t.Fatal(err)
	}
	task.CreatedAt = float64(time.Now().Add(-30*time.Second).UnixNano()) / 1e9
	if err := RegisterBackgroundTask(workspace, task); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if err := queue.ScanBackground(ctx, workspace); err != nil {
		t.Fatal(err)
	}
	claims, err := queue.ClaimNew(ctx, "runner-1", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claims=%v err=%v", claims, err)
	}
	handle, err := queue.StartClaim(ctx, workspace, "runner-1", 2, claims[0], json.RawMessage(`{"model":"test"}`))
	if err != nil || handle == nil {
		t.Fatalf("handle=%v err=%v", handle, err)
	}
	if err := handle.Close(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(task.HostRoot, task.TaskID, "result.synthesized.json")); err != nil {
		t.Fatal(err)
	}
}

func TestBackgroundScanWaitsForAnswerAfterCompaction(t *testing.T) {
	workspace, queue, task := backgroundFixture(t)
	ctx := context.Background()
	writer, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	start, _ := sessions.RunStartEntry("question-run", json.RawMessage(`{"model":"test"}`))
	end, _ := sessions.RunEndEntry("question-run", sessions.RunOutcome{Status: "waiting_for_input"})
	compactStart, _ := sessions.RunStartEntry("compact", json.RawMessage(`{"start_reason":"manual-compaction"}`))
	compactEnd, _ := sessions.RunEndEntry("compact", sessions.RunOutcome{Status: "completed", CompactionRun: true})
	ask := sessions.Entry{Kind: "message", ID: "ask-1", ParentID: "user-1", LoopName: "root",
		Message: json.RawMessage(`{"role":"assistant","content":"which option?"}`)}
	for _, entry := range []sessions.Entry{start, ask, end, compactStart, compactEnd} {
		if _, err := writer.Append(ctx, entry); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err := queue.ScanBackground(ctx, workspace); err != nil {
		t.Fatal(err)
	}
	if count, err := queue.Client.XLen(ctx, pendingRuns).Result(); err != nil || count != 0 {
		t.Fatalf("background wake queued before answer: count=%d err=%v", count, err)
	}
	entries, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	if backgroundInputPresent(entries, BackgroundNotificationID(task)) {
		t.Fatal("wake input written before answer")
	}
	if _, err := os.Stat(filepath.Join(task.HostRoot, task.TaskID, "notified")); !os.IsNotExist(err) {
		t.Fatalf("task marked notified before answer: %v", err)
	}
}

func TestLostTaskIsConsumedByRunningLoopWithoutAutoWake(t *testing.T) {
	workspace, queue, task := backgroundFixture(t)
	dir := filepath.Join(task.HostRoot, task.TaskID)
	if err := os.Remove(filepath.Join(dir, "result.json")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "pgid"), []byte("123"), 0600); err != nil {
		t.Fatal(err)
	}
	completion, ready, err := CheckBackgroundTask(task)
	if err != nil || !ready || completion.Status != "lost" {
		t.Fatalf("completion=%+v ready=%v err=%v", completion, ready, err)
	}
	ctx := context.Background()
	if err := queue.ScanBackground(ctx, workspace); err != nil {
		t.Fatal(err)
	}
	claims, err := queue.ClaimNew(ctx, "runner-1", 1)
	if err != nil || len(claims) != 0 {
		t.Fatalf("lost task woke a run: %v %v", claims, err)
	}
	_, err = queue.SubmitRun(ctx, RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"})
	if err != nil {
		t.Fatal(err)
	}
	claims, err = queue.ClaimNew(ctx, "runner-1", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claim=%v err=%v", claims, err)
	}
	handle, err := queue.StartClaim(ctx, workspace, "runner-1", 2, claims[0], json.RawMessage(`{"model":"test"}`))
	if err != nil {
		t.Fatal(err)
	}
	notices, err := handle.TakeBackgroundNotifications(ctx, workspace, "s1")
	if err != nil || len(notices) != 1 || !strings.Contains(string(notices[0].Message), "lost") {
		t.Fatalf("notices=%v err=%v", notices, err)
	}
	if err := handle.Close(ctx); err != nil {
		t.Fatal(err)
	}
}

// Repeated scans and drains must not revive deleted tasks or persisted notices.
func TestBackgroundRepeatedScanAndTake(t *testing.T) {
	for _, shape := range []string{"deleted-directory", "deleted-meta", "notification_id", "notification_ids"} {
		t.Run(shape, func(t *testing.T) {
			workspace, queue, task := backgroundFixture(t)
			ctx := context.Background()
			dir := filepath.Join(task.HostRoot, task.TaskID)
			wantInputs := 0
			if strings.HasPrefix(shape, "notification") {
				writer, err := sessions.OpenWriter(workspace, task.SessionID, nil)
				if err != nil {
					t.Fatal(err)
				}
				id, _ := json.Marshal(BackgroundNotificationID(task))
				if shape == "notification_ids" {
					id, _ = json.Marshal([]string{BackgroundNotificationID(task), "other:nonce"})
				}
				_, err = writer.Append(ctx, sessions.Entry{Kind: "message", ID: "prior-notice", LoopName: "root",
					Message: json.RawMessage(`{"role":"user","content":"completed"}`),
					Extra:   map[string]json.RawMessage{shape: id}})
				if err != nil {
					t.Fatal(err)
				}
				if err := writer.Close(); err != nil {
					t.Fatal(err)
				}
				if err := MarkBackgroundNotified(workspace, task); err != nil {
					t.Fatal(err)
				}
				wantInputs = 1
			} else if shape == "deleted-directory" {
				if err := os.RemoveAll(dir); err != nil {
					t.Fatal(err)
				}
			} else {
				for _, name := range []string{"meta.json", "result.json"} {
					if err := os.Remove(filepath.Join(dir, name)); err != nil {
						t.Fatal(err)
					}
				}
			}
			for i := 0; i < 3; i++ {
				if wantInputs > 0 {
					if err := os.Remove(filepath.Join(dir, "notified")); err != nil {
						t.Fatal(err)
					}
				}
				if err := queue.ScanBackground(ctx, workspace); err != nil {
					t.Fatal(err)
				}
				claims, err := queue.ClaimNew(ctx, "runner-1", 10)
				if err != nil || len(claims) != 0 {
					t.Fatalf("claims=%v err=%v", claims, err)
				}
				writer, err := sessions.OpenWriter(workspace, task.SessionID, nil)
				if err != nil {
					t.Fatal(err)
				}
				handle := &RunHandle{writer: writer}
				if wantInputs > 0 {
					if err := os.Remove(filepath.Join(dir, "notified")); err != nil {
						t.Fatal(err)
					}
				}
				notices, err := handle.TakeBackgroundNotifications(ctx, workspace, task.SessionID)
				if err != nil || len(notices) != 0 {
					t.Fatalf("notices=%v err=%v", notices, err)
				}
				entries, err := writer.Entries()
				if err != nil {
					t.Fatal(err)
				}
				inputs := 0
				for _, entry := range entries {
					if entry.Kind == "run_start" {
						t.Fatal("unexpected run_start")
					}
					if backgroundInputPresent([]sessions.Entry{entry}, BackgroundNotificationID(task)) {
						inputs++
					}
				}
				if inputs != wantInputs {
					t.Fatalf("inputs=%d want=%d", inputs, wantInputs)
				}
				if err := writer.Close(); err != nil {
					t.Fatal(err)
				}
				if wantInputs > 0 {
					if _, err := os.Stat(filepath.Join(dir, "notified")); err != nil {
						t.Fatal(err)
					}
				}
			}
		})
	}
}

func TestBackgroundMarkerWriteFailureDoesNotRepeatInput(t *testing.T) {
	workspace, task := backgroundFileFixture(t)
	ctx := context.Background()
	dir := filepath.Join(task.HostRoot, task.TaskID)
	if err := os.Chmod(dir, 0500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0700) })
	writer, err := sessions.OpenWriter(workspace, task.SessionID, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	handle := &RunHandle{writer: writer}
	notices, err := handle.TakeBackgroundNotifications(ctx, workspace, task.SessionID)
	if !errors.Is(err, os.ErrPermission) || len(notices) != 1 {
		t.Fatalf("expected persisted input and EACCES: notices=%v err=%v", notices, err)
	}
	for i := 0; i < 3; i++ {
		notices, err = handle.TakeBackgroundNotifications(ctx, workspace, task.SessionID)
		if !errors.Is(err, os.ErrPermission) || len(notices) != 0 {
			t.Fatalf("retry notices=%v err=%v", notices, err)
		}
	}
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if notices, err = handle.TakeBackgroundNotifications(ctx, workspace, task.SessionID); err != nil || len(notices) != 0 {
		t.Fatalf("repair notices=%v err=%v", notices, err)
	}
	entries, err := writer.Entries()
	if err != nil {
		t.Fatal(err)
	}
	inputs := 0
	for _, entry := range entries {
		if entry.Kind == "run_start" {
			t.Fatal("unexpected run_start")
		}
		if backgroundInputPresent([]sessions.Entry{entry}, BackgroundNotificationID(task)) {
			inputs++
		}
	}
	if inputs != 1 {
		t.Fatalf("inputs=%d", inputs)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestBackgroundNotifiedStatError(t *testing.T) {
	_, task := backgroundFileFixture(t)
	if err := os.Symlink("notified", filepath.Join(task.HostRoot, task.TaskID, "notified")); err != nil {
		t.Fatal(err)
	}
	for _, ignore := range []bool{false, true} {
		_, ready, err := checkBackgroundTask(task, ignore)
		if err == nil || errors.Is(err, os.ErrNotExist) || ready {
			t.Fatalf("ignore=%v ready=%v err=%v", ignore, ready, err)
		}
	}
}

func TestBackgroundWakeCrashCanRecoverWithoutDuplicatingNotification(t *testing.T) {
	workspace, queue, _ := backgroundFixture(t)
	ctx := context.Background()
	if err := queue.ScanBackground(ctx, workspace); err != nil {
		t.Fatal(err)
	}
	claims, err := queue.ClaimNew(ctx, "lost-wake", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claim: %v %v", claims, err)
	}
	owned, err := queue.StartClaim(ctx, workspace, "lost-wake", 2, claims[0], json.RawMessage(`{"model":"test"}`))
	if err != nil || owned == nil {
		t.Fatalf("start: %v", err)
	}
	if err = owned.Close(ctx); err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	if err = queue.SubmitRecovery(ctx, history); err != nil {
		t.Fatal(err)
	}
	claims, err = queue.ClaimNew(ctx, "new-wake", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("recovery claim: %v %v", claims, err)
	}
	recovered, err := queue.StartClaim(ctx, workspace, "new-wake", 2, claims[0], json.RawMessage(`{"model":"test"}`))
	if err != nil || recovered == nil {
		t.Fatalf("wake was acknowledged without recovery: %v", err)
	}
	defer recovered.Close(ctx)
	fresh, err := recovered.History()
	if err != nil {
		t.Fatal(err)
	}
	counts := map[string]int{}
	for _, entry := range fresh.Entries {
		counts[entry.Kind]++
	}
	if counts["run_start"] != 1 || counts["run_recovered"] != 1 || len(fresh.Entries) != len(history.Entries)+1 {
		t.Fatalf("notification was duplicated: %v", counts)
	}
}
