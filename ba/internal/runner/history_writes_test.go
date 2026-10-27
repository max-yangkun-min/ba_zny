package runner

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"testing"
)

func TestHistoryWritesBusyReleaseAndNoNextRun(t *testing.T) {
	ctx := context.Background()
	queue, done := redisFixture(t)
	defer done()
	workspace, _ := historyFixture(t)
	service := HistoryWrites{Workspace: workspace, Queue: queue}
	owner, err := service.Open(ctx, "s1")
	if err != nil {
		t.Fatal(err)
	}
	_, err = queue.SendCommand(ctx, "s1", Command{ID: "stop", Kind: "StopRun", Payload: json.RawMessage(`{"run_id":"future"}`)})
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 105; i++ {
		entry, err := service.Submit(ctx, "s1", fmt.Sprint(i), "AppendRecord", HistoryWrite{Record: sessions.Entry{Kind: "console_selection", ID: fmt.Sprint(i)}})
		if err != nil || entry.LogSeq != 0 {
			t.Fatalf("queued %d: %+v %v", i, entry, err)
		}
	}
	if err := owner.Close(); err != nil {
		t.Fatal(err)
	}
	if err := service.DrainIdle(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	if len(history.Entries) != 105 {
		t.Fatalf("records=%d", len(history.Entries))
	}
	for i, entry := range history.Entries {
		if entry.LogSeq != uint64(i+1) {
			t.Fatalf("sequence=%d", entry.LogSeq)
		}
	}
	pending, err := queue.readCommands(ctx, "s1")
	if err != nil || len(pending) != 1 || pending[0].Command.ID != "stop" {
		t.Fatalf("pending=%+v err=%v", pending, err)
	}
	if _, err := service.Submit(ctx, "s1", "0", "AppendRecord", HistoryWrite{Record: sessions.Entry{Kind: "console_selection"}}); err != nil {
		t.Fatal(err)
	}
	history, _ = sessions.ReadRootHistoryAt(workspace, "s1")
	if len(history.Entries) != 105 {
		t.Fatal("duplicate append")
	}
}

func TestHistoryWritesFinalizationBranchAndTruncateReceipt(t *testing.T) {
	ctx := context.Background()
	queue, done := redisFixture(t)
	defer done()
	workspace, _ := historyFixture(t)
	service := HistoryWrites{Workspace: workspace, Queue: queue}
	owner, err := service.Open(ctx, "s1")
	if err != nil {
		t.Fatal(err)
	}
	start, _ := sessions.RunStartEntry("old", json.RawMessage(`{"branch_tip":""}`))
	for _, entry := range []sessions.Entry{start, {Kind: "message", ID: "old-tip"}, {Kind: "message", ID: "new-tip", ParentID: "old-tip"}} {
		if _, err := owner.Append(ctx, entry); err != nil {
			t.Fatal(err)
		}
	}
	tip := "old-tip"
	_, err = service.Submit(ctx, "s1", "followup", "AppendRecord", HistoryWrite{RunID: "old", BranchTip: &tip, Record: sessions.Entry{Kind: "post_chat_followup", ID: "followup"}})
	if err != nil {
		t.Fatal(err)
	}
	_, err = service.Submit(ctx, "s1", "mode", "AppendRecord", HistoryWrite{BranchTip: &tip, Record: sessions.Entry{Kind: "mode_change", ID: "mode"}})
	if err != nil {
		t.Fatal(err)
	}
	if err := owner.Close(); err != nil {
		t.Fatal(err)
	}
	if err := service.DrainIdle(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	history, _ := sessions.ReadRootHistoryAt(workspace, "s1")
	if history.ActiveBranch != "new-tip" || len(history.Entries) != 5 || history.Entries[4].Kind != "history_write_result" {
		t.Fatalf("history=%+v", history)
	}
	first, err := service.Submit(ctx, "s1", "truncate", "Truncate", HistoryWrite{TargetID: "old-tip"})
	if err != nil {
		t.Fatal(err)
	}
	second, err := service.Submit(ctx, "s1", "truncate", "Truncate", HistoryWrite{TargetID: "old-tip"})
	if err != nil {
		t.Fatal(err)
	}
	if first.LogSeq != second.LogSeq || first.LogSeq != 6 {
		t.Fatalf("truncate=%+v retry=%+v", first, second)
	}
	next, err := service.Submit(ctx, "s1", "native", "AppendRecord", HistoryWrite{Record: sessions.Entry{Kind: "message", ID: "native", ParentID: "old-tip"}})
	if err != nil || next.LogSeq != 7 {
		t.Fatalf("native=%+v err=%v", next, err)
	}
}

func TestHistoryWriteKindsDirectAndOwnedMatch(t *testing.T) {
	for _, kind := range []string{"session_header", "mode_change", "rewind_marker", "post_chat_followup", "run_timing", "turn_timing", "console_selection", "mark_deprecated", "restore_deprecated", "message", "ask_user_answer", "context", "tool_result"} {
		t.Run(kind, func(t *testing.T) {
			ctx := context.Background()
			queue, done := redisFixture(t)
			defer done()
			workspace, _ := historyFixture(t)
			service := HistoryWrites{Workspace: workspace, Queue: queue}
			record := sessions.Entry{Kind: kind, ID: "record", LoopName: "root", Message: json.RawMessage(`{"role":"user","content":"sample"}`)}
			direct, err := service.Submit(ctx, "s1", "direct", "AppendRecord", HistoryWrite{Record: record})
			if err != nil {
				t.Fatal(err)
			}
			owner, err := service.Open(ctx, "s1")
			if err != nil {
				t.Fatal(err)
			}
			if _, err := service.Submit(ctx, "s1", "owned", "AppendRecord", HistoryWrite{Record: record}); err != nil {
				t.Fatal(err)
			}
			handle := &RunHandle{writer: owner, lease: Lease{Redis: queue, SessionID: "s1"}}
			if _, _, err := handle.DrainRunCommands(ctx, "r", "", false); err != nil {
				t.Fatal(err)
			}
			entries, err := owner.Entries()
			if err != nil {
				t.Fatal(err)
			}
			if err := owner.Close(); err != nil {
				t.Fatal(err)
			}
			owned := entries[len(entries)-1]
			delete(direct.Extra, "command_id")
			delete(owned.Extra, "command_id")
			direct.LogSeq = 0
			owned.LogSeq = 0
			a, _ := json.Marshal(direct)
			b, _ := json.Marshal(owned)
			if string(a) != string(b) {
				t.Fatalf("direct=%s owned=%s", a, b)
			}
		})
	}
}

func TestHistoryCommandAdvancesOwnedRunParent(t *testing.T) {
	ctx := context.Background()
	queue, done := redisFixture(t)
	defer done()
	workspace, _ := historyFixture(t)
	service := HistoryWrites{Workspace: workspace, Queue: queue}
	writer, err := service.Open(ctx, "s1")
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	if _, err := writer.Append(ctx, sessions.Entry{Kind: "message", ID: "old"}); err != nil {
		t.Fatal(err)
	}
	tip := "old"
	if _, err := service.Submit(ctx, "s1", "mode", "AppendRecord", HistoryWrite{BranchTip: &tip, Record: sessions.Entry{Kind: "mode_change", ID: "mode"}}); err != nil {
		t.Fatal(err)
	}
	handle := &RunHandle{writer: writer, lease: Lease{Redis: queue, SessionID: "s1"}}
	written, stopped, err := handle.DrainRunCommands(ctx, "r", "old", false)
	if err != nil || stopped || len(written) != 1 || written[0].ID != "mode" {
		t.Fatalf("written=%+v stopped=%v err=%v", written, stopped, err)
	}
	if written[0].ParentID != "old" {
		t.Fatalf("wrong parent: %+v", written[0])
	}
	if _, err := writer.Append(ctx, sessions.Entry{Kind: "message", ID: "next", ParentID: written[0].ID}); err != nil {
		t.Fatal(err)
	}
	history, _ := writer.Entries()
	active := sessions.HistoryFromEntries(history).ActiveBranchEntries()
	if len(active) != 3 || active[1].Kind != "mode_change" {
		t.Fatalf("mode fell off branch: %+v", active)
	}
}

func TestQueuedTruncateMissingTargetIsAcknowledged(t *testing.T) {
	ctx := context.Background()
	queue, done := redisFixture(t)
	defer done()
	workspace, _ := historyFixture(t)
	service := HistoryWrites{Workspace: workspace, Queue: queue}
	writer, err := service.Open(ctx, "s1")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.Submit(ctx, "s1", "missing", "Truncate", HistoryWrite{TargetID: "missing"}); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err := service.DrainIdle(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	pending, err := queue.readCommands(ctx, "s1")
	if err != nil || len(pending) != 0 {
		t.Fatalf("pending=%+v err=%v", pending, err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil || len(history.Entries) != 1 || history.Entries[0].Kind != "history_write_result" {
		t.Fatalf("history=%+v err=%v", history, err)
	}
}

func TestFollowupWriterRechecksBusinessRunButKeepsOtherAnnotations(t *testing.T) {
	for _, next := range []string{"same", "manual-compaction", "business"} {
		t.Run(next, func(t *testing.T) {
			ctx := context.Background()
			queue, done := redisFixture(t)
			defer done()
			workspace, _ := historyFixture(t)
			service := HistoryWrites{Workspace: workspace, Queue: queue}
			w, err := service.Open(ctx, "s1")
			if err != nil {
				t.Fatal(err)
			}
			start, _ := sessions.RunStartEntry("old", json.RawMessage(`{"branch_tip":""}`))
			end, _ := sessions.RunEndEntry("old", sessions.RunOutcome{Status: "completed"})
			for _, e := range []sessions.Entry{start, {Kind: "message", ID: "old-tip"}, end} {
				if _, err = w.Append(ctx, e); err != nil {
					t.Fatal(err)
				}
			}
			if next != "same" {
				spec := json.RawMessage(`{"branch_tip":"old-tip"}`)
				if next == "manual-compaction" {
					spec = json.RawMessage(`{"branch_tip":"old-tip","start_reason":"manual-compaction"}`)
				}
				control, _ := sessions.RunStartEntry("new", spec)
				if _, err = w.Append(ctx, control); err != nil {
					t.Fatal(err)
				}
			}
			tip := "old-tip"
			for _, kind := range []string{"post_chat_followup", "turn_timing"} {
				if _, err = service.Submit(ctx, "s1", kind, "AppendRecord", HistoryWrite{RunID: "old", BranchTip: &tip, Record: sessions.Entry{Kind: kind}}); err != nil {
					t.Fatal(err)
				}
			}
			if err = service.Drain(ctx, "s1", w); err != nil {
				t.Fatal(err)
			}
			w.Close()
			first, err := service.Submit(ctx, "s1", "post_chat_followup", "AppendRecord", HistoryWrite{RunID: "old", BranchTip: &tip, Record: sessions.Entry{Kind: "post_chat_followup"}})
			if err != nil {
				t.Fatal(err)
			}
			h, err := sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			counts := map[string]int{}
			for _, e := range h.Entries {
				counts[e.Kind]++
			}
			want := 1
			if next == "business" {
				want = 0
				if first.Kind != "history_write_result" {
					t.Fatalf("retry lost stale receipt: %+v", first)
				}
			}
			if counts["post_chat_followup"] != want || counts["turn_timing"] != 1 {
				t.Fatalf("counts=%v", counts)
			}
		})
	}
}

func TestFollowupWriterRechecksExchangeAtQueuedAppend(t *testing.T) {
	for _, input := range []string{"user", "assistant", "system-reminder", "system-notification"} {
		t.Run(input, func(t *testing.T) {
			ctx := context.Background()
			queue, done := redisFixture(t)
			defer done()
			workspace, _ := historyFixture(t)
			service := HistoryWrites{Workspace: workspace, Queue: queue}
			w, err := service.Open(ctx, "s1")
			if err != nil {
				t.Fatal(err)
			}
			defer w.Close()
			start, _ := sessions.RunStartEntry("run", json.RawMessage(`{"branch_tip":""}`))
			for _, e := range []sessions.Entry{start, {Kind: "message", ID: "user", Message: json.RawMessage(`{"role":"user","content":"question"}`)}, {Kind: "message", ID: "answer", ParentID: "user", Message: json.RawMessage(`{"role":"assistant","content":"answer"}`)}} {
				if _, err = w.Append(ctx, e); err != nil {
					t.Fatal(err)
				}
			}
			tip := "answer"
			write := HistoryWrite{RunID: "run", BranchTip: &tip, Record: sessions.Entry{Kind: "post_chat_followup", Extra: map[string]json.RawMessage{"data": json.RawMessage(`{"assistant_entry_id":"answer","suggestions":["old"]}`)}}}
			if _, err = service.Submit(ctx, "s1", "followup", "AppendRecord", write); err != nil {
				t.Fatal(err)
			}
			role, content := "user", any("next")
			if input == "assistant" {
				role = "assistant"
			} else if input != "user" {
				content = []map[string]string{{"type": "text", "text": "<" + input + ">background</" + input + ">"}}
			}
			message, _ := json.Marshal(map[string]any{"role": role, "content": content})
			if _, err = w.Append(ctx, sessions.Entry{Kind: "message", ID: "next", ParentID: "answer", Message: message}); err != nil {
				t.Fatal(err)
			}
			if err = service.Drain(ctx, "s1", w); err != nil {
				t.Fatal(err)
			}
			entries, err := w.Entries()
			if err != nil {
				t.Fatal(err)
			}
			got := entries[len(entries)-1].Kind
			want := "history_write_result"
			if input == "system-reminder" || input == "system-notification" {
				want = "post_chat_followup"
			}
			if got != want {
				t.Fatalf("got=%s want=%s", got, want)
			}
		})
	}
}

func TestRunHandlePersistsMessageExecution(t *testing.T) {
	workspace, _ := historyFixture(t)
	writer, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	handle := &RunHandle{writer: writer, runID: "execution-one"}
	entry, err := handle.Append(context.Background(), sessions.Entry{Kind: "message", Message: json.RawMessage(`{"role":"assistant","content":"done"}`)})
	if err != nil {
		t.Fatal(err)
	}
	if string(entry.Extra["input_run_id"]) != `"execution-one"` {
		t.Fatalf("missing provenance: %+v", entry)
	}
}
