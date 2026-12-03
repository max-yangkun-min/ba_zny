package server

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
)

func TestPreparedAnswerReceiptKeepsNewTipAndRejectsLaterChanges(t *testing.T) {
	for _, change := range []string{"none", "rewind", "another-answer"} {
		t.Run(change, func(t *testing.T) {
			c, writes := finalizationFixture(t)
			ctx := context.Background()
			writer, err := writes.Open(ctx, "s1")
			if err != nil {
				t.Fatal(err)
			}
			start, _ := sessions.RunStartEntry("old", json.RawMessage(`{"branch_tip":""}`))
			question := sessions.Entry{Kind: "message", ID: "old-client-tip", LoopName: "root", Message: json.RawMessage(`{"role":"assistant","tool_calls":[{"id":"q","function":{"name":"AskUserQuestion","arguments":"{}"}}]}`)}
			end, _ := sessions.RunEndEntry("old", sessions.RunOutcome{Status: "waiting_for_input", PauseToolData: json.RawMessage(`{"tool_call_id":"q"}`)})
			for _, entry := range []sessions.Entry{start, question, end} {
				if _, err := writer.Append(ctx, entry); err != nil {
					t.Fatal(err)
				}
			}
			writer.Close()
			answer := map[string]any{"tool_call_id": "q", "answer": "yes"}
			receipt, err := PrepareRunnerAnswer(ctx, c.Workspace, writes.Queue, "s1", "u", "q", answer, "fixed-answer-run", nil)
			if err != nil {
				t.Fatal(err)
			}
			if receipt.RunID != "fixed-answer-run" || receipt.BranchTip == "" || receipt.BranchTip == "old-client-tip" || receipt.AdmissionLogSeq == 0 {
				t.Fatalf("receipt omitted answer: %+v", receipt)
			}
			duplicate, err := PrepareRunnerAnswer(ctx, c.Workspace, writes.Queue, "s1", "u", "q", answer, "fixed-answer-run", nil)
			if err != nil || duplicate != receipt {
				t.Fatalf("unstable receipt: %+v %v", duplicate, err)
			}
			if change != "none" {
				writer, err = writes.Open(ctx, "s1")
				if err != nil {
					t.Fatal(err)
				}
				if change == "rewind" {
					_, err = writer.TruncateTo(ctx, "old-client-tip")
				} else {
					_, err = writer.Append(ctx, sessions.Entry{Kind: "ask_user_answer", ID: "another-answer", ParentID: receipt.BranchTip, LoopName: "root", Extra: map[string]json.RawMessage{"data": json.RawMessage(`{"tool_call_id":"another-child","answer":"other"}`)}})
				}
				if err != nil {
					t.Fatal(err)
				}
				writer.Close()
			}
			if err := writes.Queue.Init(ctx); err != nil {
				t.Fatal(err)
			}
			if _, err := writes.Queue.SubmitRun(ctx, runner.RunRequest{SessionID: "s1", UserID: "u", RunID: receipt.RunID, Kind: "start", ExpectedAdmissionLogSeq: &receipt.AdmissionLogSeq, Input: &runner.ChatInput{BranchTip: receipt.BranchTip, StartReason: "ask-user-resume"}}); err != nil {
				t.Fatal(err)
			}
			claims, err := writes.Queue.ClaimNew(ctx, "worker", 1)
			if err != nil || len(claims) != 1 {
				t.Fatalf("claims: %v %v", claims, err)
			}
			prepared := false
			spec, _ := json.Marshal(map[string]any{"branch_tip": receipt.BranchTip})
			handle, err := writes.Queue.StartClaim(ctx, c.Workspace, "worker", 1, claims[0], spec, func(context.Context, []sessions.Entry, *sessions.Writer) error { prepared = true; return nil })
			if err != nil {
				t.Fatal(err)
			}
			if change == "none" {
				if handle == nil || !prepared {
					t.Fatal("unchanged answer was not admitted")
				}
				entries, err := handle.Entries()
				if err != nil {
					t.Fatal(err)
				}
				branch := sessions.HistoryFromEntries(entries).ActiveBranchEntries()
				found := false
				for _, entry := range branch {
					if entry.ID == receipt.BranchTip && entry.Kind == "ask_user_answer" {
						found = true
					}
				}
				if !found {
					t.Fatal("admitted branch dropped the new answer")
				}
				if err := handle.EndWithOutcome(ctx, sessions.RunOutcome{Status: "completed"}); err != nil {
					t.Fatal(err)
				}
			} else {
				if handle != nil {
					handle.Close(ctx)
				}
				if handle != nil || prepared {
					t.Fatal("stale answer reached execution preparation")
				}
				history, err := sessions.ReadRootMetadataAt(c.Workspace, "s1")
				if err != nil {
					t.Fatal(err)
				}
				last := history.Entries[len(history.Entries)-1]
				if last.Kind != "run_rejected" {
					t.Fatalf("no rejection receipt: %+v", last)
				}
			}
		})
	}
}
