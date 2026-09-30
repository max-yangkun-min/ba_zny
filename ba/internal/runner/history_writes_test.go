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
	start, _ := sessions.RunStartEntry("old", json.RawMessage(`{}`))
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
