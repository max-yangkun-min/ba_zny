package server

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
)

func backgroundNoticeFixture(t *testing.T, workspace, sid string, result string) runner.BackgroundTask {
	t.Helper()
	root := t.TempDir()
	task := runner.BackgroundTask{
		SessionID: sid, UserID: "u", TaskID: "bg-test", RunNonce: "nonce",
		HostRoot: root, ContainerRoot: "/var/blade/bg", Command: "date", Description: "check time",
		CreatedAt: float64(time.Now().Unix()),
	}
	dir := filepath.Join(root, task.TaskID)
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	meta, _ := json.Marshal(map[string]any{"id": task.TaskID, "run_nonce": task.RunNonce, "created_at": task.CreatedAt})
	files := map[string]string{"meta.json": string(meta), "combined.log": "first\nsecond\n"}
	if result != "" {
		files["result.json"] = result
	}
	for name, body := range files {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := runner.RegisterBackgroundTask(workspace, task); err != nil {
		t.Fatal(err)
	}
	return task
}

func TestReplayBackgroundCompletionDoesNotWakeSession(t *testing.T) {
	d, c := subagentQueueFixture(t, false)
	ctx := context.Background()
	task := backgroundNoticeFixture(t, c.Workspace, "parent", `{"run_nonce":"nonce","exit_code":0}`)
	task.Replay = true
	if err := runner.RegisterBackgroundTask(c.Workspace, task); err != nil {
		t.Fatal(err)
	}
	if err := d.business.scanBackground(ctx, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(task.HostRoot, task.TaskID, "notified")); err != nil {
		t.Fatal(err)
	}
	state, err := d.business.store.Snapshot(ctx, "parent")
	if err != nil || len(state.Items) != 0 {
		t.Fatalf("replay background completion entered the queue: %+v %v", state, err)
	}
}

func TestBackgroundNoticeRecoversMarkerAndWakesIdleSession(t *testing.T) {
	d, c := subagentQueueFixture(t, false)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	task := backgroundNoticeFixture(t, c.Workspace, "parent", `{"run_nonce":"nonce","exit_code":0}`)
	marker := filepath.Join(task.HostRoot, task.TaskID, "notified")
	if err := os.Mkdir(marker+".tmp", 0700); err != nil {
		t.Fatal(err)
	}
	q := d.business
	if err := q.scanBackground(ctx, nil); err == nil {
		t.Fatal("expected marker write to fail")
	}
	eventID := "bg-notify:bg-test:nonce"
	input, err := q.store.Prepared(ctx, "parent", eventID)
	if err != nil || input.Status != "accepted" {
		t.Fatalf("no durable input before marker error: %+v %v", input, err)
	}
	if err := os.Remove(marker + ".tmp"); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := q.scanBackground(ctx, nil); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := os.Stat(marker); err != nil {
		t.Fatal(err)
	}
	state, _ := q.store.Snapshot(ctx, "parent")
	if len(state.Items) != 1 {
		t.Fatalf("duplicate notice: %+v", state)
	}
	if err := d.dispatch(ctx, "parent"); err != nil {
		t.Fatal(err)
	}
	runSubagentQueueClaim(t, ctx, d, func(_ context.Context, input llm.Request) (llm.Message, error) {
		text := fmt.Sprint(input.Messages)
		if strings.Count(text, "check time") != 1 {
			t.Errorf("missing or duplicated background notice: %s", text)
		}
		return llm.Message{Role: "assistant", Content: "received"}, nil
	})
	if err := c.Consume(ctx, "parent"); err != nil {
		t.Fatal(err)
	}
	input, _ = q.store.Prepared(ctx, "parent", eventID)
	if input.QueueStatus != chatqueue.Consumed {
		t.Fatalf("notification not settled: %+v", input)
	}
	history, err := d.history(ctx, "parent")
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range history.Entries {
		if string(entry.Extra["event_id"]) != fmt.Sprintf("%q", eventID) {
			continue
		}
		if string(entry.Extra["input_kind"]) != `"system"` {
			t.Fatalf("background notice attributed to user: %+v", entry.Extra)
		}
		var wire map[string]any
		raw, _ := json.Marshal(entry)
		_ = json.Unmarshal(raw, &wire)
		events := projections.EventsFromRecord(wire)
		if len(events) != 1 || events[0].Type != "bg:tasks_completed" {
			t.Fatalf("background refresh no longer projected: %+v", events)
		}
		input, err := snapshotHistoryInput(snapshotFromEntries(history.Entries), false)
		if err != nil {
			t.Fatal(err)
		}
		turns, err := projections.NewBuilder(projections.BuilderOptions{}).ProjectHistory(input)
		if err != nil {
			t.Fatal(err)
		}
		var notice map[string]any
		for _, turn := range turns {
			if turn.ID == entry.ID && turn.Role == projections.RoleSystem && len(turn.Blocks) == 2 {
				notice, _ = turn.Blocks[1].Content.(map[string]any)
			}
		}
		source, _ := notice["metadata"].(map[string]any)
		if notice["notification_type"] != "bg:wakeup" || notice["title"] != "check time" ||
			source["event_id"] != eventID || source["task_id"] != task.TaskID {
			t.Fatalf("background log link missing from projected history: %+v", notice)
		}
		task := events[0].Payload["tasks"].([]any)[0].(map[string]any)
		if task["status"] != "succeeded" || task["output_lines_count"] != float64(2) || len(task["output_preview"].([]any)) != 2 {
			t.Fatalf("background event snapshot changed: %+v", task)
		}
		return
	}
	t.Fatal("background source event ID missing from the journal")
}

func TestBackgroundNoticeUsesSteerDuringRunAndAfterAnswer(t *testing.T) {
	for _, answering := range []bool{false, true} {
		t.Run(fmt.Sprintf("answering=%t", answering), func(t *testing.T) {
			d, c := subagentQueueFixture(t, false)
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			task := backgroundNoticeFixture(t, c.Workspace, "parent", `{"run_nonce":"nonce","exit_code":7}`)
			if answering {
				start, _ := sessions.RunStartEntry("question-run", json.RawMessage(`{"branch_tip":""}`))
				pause, _ := sessions.RunEndEntry("question-run", sessions.RunOutcome{Status: "waiting_for_input",
					PauseToolData: json.RawMessage(`{"name":"builtin:AskUserQuestion","tool_call_id":"bg-q"}`)})
				question := sessions.Entry{Kind: "message", ID: "question", LoopName: "root",
					Message: json.RawMessage(`{"role":"assistant","content":"","tool_calls":[{"id":"bg-q","function":{"name":"AskUserQuestion","arguments":"{}"}}]}`)}
				appendSubagentFixtureHistory(t, ctx, c.Workspace, "parent", start, question, pause)
				if err := d.business.scanBackground(ctx, nil); err != nil {
					t.Fatal(err)
				}
				if err := d.dispatch(ctx, "parent"); err != nil || len(pendingQueueRuns(t, d.queue)) != 0 {
					t.Fatalf("waiting session admitted a background input: %v", err)
				}
				_, err := SubmitRunnerAnswer(ctx, c.Workspace, d.queue, "parent", "u", "bg-q",
					map[string]any{"tool_call_id": "bg-q", "answer": "confirmed option"})
				if err != nil {
					t.Fatal(err)
				}
			} else {
				_, err := d.queue.SubmitRun(ctx, runner.RunRequest{
					SessionID: "parent", UserID: "u", RunID: "active-run", Kind: "start",
					Input: &runner.ChatInput{Message: json.RawMessage(`"start"`)},
				})
				if err != nil {
					t.Fatal(err)
				}
			}
			calls := 0
			runSubagentQueueClaim(t, ctx, d, func(work context.Context, request llm.Request) (llm.Message, error) {
				calls++
				if !answering && calls == 1 {
					if err := d.business.scanBackground(ctx, nil); err != nil {
						return llm.Message{}, err
					}
					if err := d.dispatch(ctx, "parent"); err != nil {
						return llm.Message{}, err
					}
					<-work.Done()
					return llm.Message{}, work.Err()
				}
				text := fmt.Sprint(request.Messages)
				if strings.Count(text, "check time") != 1 || !strings.Contains(text, "退出码 7") ||
					answering && !strings.Contains(text, "confirmed option") {
					t.Errorf("model input did not contain the expected steer and answer: %s", text)
				}
				return llm.Message{Role: "assistant", Content: "received"}, nil
			})
			want := 2
			if answering {
				want = 1
			}
			if calls != want {
				t.Fatalf("model calls = %d, want %d", calls, want)
			}
			if err := c.Consume(ctx, "parent"); err != nil {
				t.Fatal(err)
			}
			receipt, _ := d.business.store.Prepared(ctx, task.SessionID, "bg-notify:"+runner.BackgroundNotificationID(task))
			if receipt.QueueStatus != chatqueue.Consumed {
				t.Fatalf("steer not settled: %+v", receipt)
			}
		})
	}
}

func TestBackgroundScannerHonorsLegacyReceiptsAndQuietTerminalStates(t *testing.T) {
	for _, tc := range []struct {
		name, historical, status string
	}{
		{"single", "notification_id", "succeeded"},
		{"batch", "notification_ids", "succeeded"},
		{"cancelled", "", "cancelled"},
		{"lost", "", "lost"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d, c := subagentQueueFixture(t, false)
			ctx := context.Background()
			task := backgroundNoticeFixture(t, c.Workspace, "parent", "")
			dir := filepath.Join(task.HostRoot, task.TaskID)
			result := fmt.Sprintf(`{"run_nonce":"nonce","synthesized":true,"synthesized_status":%q}`, tc.status)
			if err := os.WriteFile(filepath.Join(dir, "result.synthesized.json"), []byte(result), 0600); err != nil {
				t.Fatal(err)
			}
			if tc.historical != "" {
				var id any = runner.BackgroundNotificationID(task)
				if tc.historical == "notification_ids" {
					id = []string{id.(string)}
				}
				data, _ := json.Marshal(id)
				appendSubagentFixtureHistory(t, ctx, c.Workspace, "parent", sessions.Entry{
					ID: "old-input", Kind: "message", Message: json.RawMessage(`{"role":"user","content":"old notice"}`),
					Extra: map[string]json.RawMessage{tc.historical: data},
				})
			}
			if err := d.business.scanBackground(ctx, nil); err != nil {
				t.Fatal(err)
			}
			view, _ := d.business.store.Snapshot(ctx, "parent")
			if len(view.Items) != 0 {
				t.Fatalf("unexpected background notification: %+v", view)
			}
			_, err := os.Stat(filepath.Join(dir, "notified"))
			if tc.historical != "" && err != nil {
				t.Fatalf("legacy completion was not marked: %v", err)
			}
		})
	}
}

func TestWaitBindsBackgroundNonceAndMixesCommandsWithAgents(t *testing.T) {
	d, c := subagentQueueFixture(t, false)
	ctx := context.Background()
	task := backgroundNoticeFixture(t, c.Workspace, "parent", "")
	if err := d.business.enqueueSubagent(ctx, "s1", "agent-req", "task", ""); err != nil {
		t.Fatal(err)
	}
	name := "/root/one"
	children := []sessions.Session{{ID: "s1", SubagentName: &name}}
	wait := func(targets []subagentTarget) (map[string]any, error) {
		return d.business.waitSubagents(ctx, targets, children, 0, nil, "parent", "u")
	}
	target := subagentTarget{Kind: "command", TaskID: task.TaskID, Nonce: "other"}
	if _, err := wait([]subagentTarget{target}); err == nil || !strings.Contains(err.Error(), "nonce") {
		t.Fatalf("nonce mismatch accepted: %v", err)
	}
	target.Nonce = ""
	result, err := wait([]subagentTarget{target})
	if err != nil || result["timed_out"] != true {
		t.Fatalf("running command wasn't left running: %+v %v", result, err)
	}
	if _, err := os.Stat(filepath.Join(task.HostRoot, task.TaskID, "stop_request.json")); !os.IsNotExist(err) {
		t.Fatalf("wait attempted to stop the command: %v", err)
	}
	if err := os.WriteFile(filepath.Join(task.HostRoot, task.TaskID, "result.json"), []byte(`{"run_nonce":"nonce","exit_code":0}`), 0600); err != nil {
		t.Fatal(err)
	}
	target.Nonce = task.RunNonce
	result, err = wait([]subagentTarget{{Kind: "agent", Name: "one", RequestID: "agent-req"}, target})
	if err != nil || result["timed_out"] != true {
		t.Fatalf("mixed wait unexpectedly settled: %+v %v", result, err)
	}
	items := result["items"].([]subagentResult)
	if items[0].State != "running" || items[1].State != "ended" || items[1].EndReason != "succeeded" {
		t.Fatalf("mixed wait crossed target identities: %+v", items)
	}
}
