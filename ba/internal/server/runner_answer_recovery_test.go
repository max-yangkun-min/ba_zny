package server

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

func TestPreparedAnswerRecoveryClassificationSurvivesLostResponse(t *testing.T) {
	yes, no := true, false
	for _, tc := range []struct {
		name, runID string
		policy      *bool
		recovered   int
	}{
		{"socket_interactive", "run_abcd1234ef56", &yes, 1},
		{"extension_interactive", "12a8c79039b6446fb3c62dca69d61e01", &yes, 1},
		{"owned_socket", "run_abcd1234ef56", &no, 0},
		{"owned_uuid", "12a8c79039b6446fb3c62dca69d61e01", &no, 0},
		{"owned_deterministic", "", &no, 0},
		{"legacy_deterministic", "", nil, 1},
		{"legacy_custom_unknown_owner", "run_abcd1234ef56", nil, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			workspace, queue := s1AnswerFixture(t)
			ctx := context.Background()
			answer := map[string]any{"tool_call_id": "q-s1", "answer": "yes"}
			receipt, err := PrepareRunnerAnswer(ctx, workspace, queue, "s1", "alice", "q-s1", answer, tc.runID, tc.policy)
			if err != nil {
				t.Fatal(err)
			}
			// The first response was lost. A retry must not reclassify the
			// durable answer even if its requested ID and policy differ.
			retryPolicy := tc.policy == nil || !*tc.policy
			retry, err := PrepareRunnerAnswer(ctx, workspace, queue, "s1", "alice", "q-s1", answer, "different-retry-id", &retryPolicy)
			if err != nil || retry != receipt {
				t.Fatalf("receipt changed: %+v %v", retry, err)
			}
			history, err := sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil || len(history.Entries) != 4 {
				t.Fatalf("duplicate append: %+v %v", history.Entries, err)
			}
			raw, exists := history.Entries[3].Extra["resume_on_restart"]
			if tc.policy == nil {
				if exists {
					t.Fatal("retry classified an unknown legacy answer")
				}
			} else {
				want, _ := json.Marshal(*tc.policy)
				if !exists || string(raw) != string(want) {
					t.Fatalf("classification changed: %s", raw)
				}
			}
			if n, err := queue.Client.XLen(ctx, "runs:pending").Result(); err != nil || n != 0 {
				t.Fatalf("prepare delivered work: %d %v", n, err)
			}
			count, err := RecoverRunnerAnswer(ctx, workspace, queue, "s1", "alice")
			if err != nil || count != tc.recovered {
				t.Fatalf("recovered=%d err=%v", count, err)
			}
			if n, err := queue.Client.XLen(ctx, "runs:pending").Result(); err != nil || n != int64(tc.recovered) {
				t.Fatalf("pending=%d err=%v", n, err)
			}
		})
	}
}

func TestAnswerRecoveryMalformedClassificationNeverFallsBack(t *testing.T) {
	for _, raw := range []string{`false`, `null`, `"true"`, `1`, `{}`, `[]`} {
		t.Run(raw, func(t *testing.T) {
			workspace, queue := s1AnswerFixture(t)
			ctx := context.Background()
			writer, err := sessions.OpenWriter(workspace, "s1", nil)
			if err != nil {
				t.Fatal(err)
			}
			id := "answer-record"
			_, err = writer.Append(ctx, sessions.Entry{Kind: "ask_user_answer", ID: id, ParentID: "question-s1", LoopName: "root", Extra: map[string]json.RawMessage{
				"run_id":            mustJSON(answerRunID("q-s1", id)),
				"data":              json.RawMessage(`{"tool_call_id":"q-s1","answer":"yes"}`),
				"resume_on_restart": json.RawMessage(raw),
			}})
			if err != nil {
				t.Fatal(err)
			}
			if err := writer.Close(); err != nil {
				t.Fatal(err)
			}
			count, err := RecoverRunnerAnswer(ctx, workspace, queue, "s1", "alice")
			if err != nil || count != 0 {
				t.Fatalf("recovered=%d err=%v", count, err)
			}
			if n, err := queue.Client.XLen(ctx, "runs:pending").Result(); err != nil || n != 0 {
				t.Fatalf("malformed classification delivered: %d %v", n, err)
			}
		})
	}
}

func TestRecoveredAnswerRetainsReceiptAdmissionFence(t *testing.T) {
	for _, change := range []string{"none", "detached_followup", "timing", "event", "history", "another_answer", "new_run", "rewind"} {
		t.Run(change, func(t *testing.T) {
			workspace, queue := s1AnswerFixture(t)
			ctx := context.Background()
			eligible := true
			receipt, err := PrepareRunnerAnswer(ctx, workspace, queue, "s1", "alice", "q-s1",
				map[string]any{"tool_call_id": "q-s1", "answer": "yes"}, "run_socket_answer", &eligible)
			if err != nil {
				t.Fatal(err)
			}
			if change != "none" {
				writer, err := sessions.OpenWriter(workspace, "s1", nil)
				if err != nil {
					t.Fatal(err)
				}
				var records []sessions.Entry
				switch change {
				case "detached_followup", "timing":
					kind := "post_chat_followup"
					if change == "timing" {
						kind = "turn_timing"
					}
					records = []sessions.Entry{{Kind: kind, ID: "annotation", Extra: map[string]json.RawMessage{"data": json.RawMessage(`{}`)}}}
				case "event":
					records = []sessions.Entry{{Kind: "event", Extra: map[string]json.RawMessage{"data": json.RawMessage(`{}`)}}}
				case "history":
					records = []sessions.Entry{{Kind: "message", ID: "later-message", ParentID: receipt.BranchTip, Message: json.RawMessage(`{"role":"user","content":"later"}`)}}
				case "another_answer":
					records = []sessions.Entry{{Kind: "ask_user_answer", ID: "another-answer", ParentID: receipt.BranchTip, Extra: map[string]json.RawMessage{
						"run_id": mustJSON("other-run"), "resume_on_restart": json.RawMessage(`false`), "data": json.RawMessage(`{"tool_call_id":"other-question","answer":"other"}`),
					}}}
				case "new_run":
					spec, _ := json.Marshal(map[string]any{"branch_tip": receipt.BranchTip})
					start, _ := sessions.RunStartEntry("new-run", spec)
					end, _ := sessions.RunEndEntry("new-run", sessions.RunOutcome{Status: "completed"})
					records = []sessions.Entry{start, end}
				case "rewind":
					records = []sessions.Entry{{Kind: "rewind_marker", TargetID: "question-s1"}}
				}
				for _, record := range records {
					if _, err = writer.Append(ctx, record); err != nil {
						t.Fatal(err)
					}
				}
				if err = writer.Close(); err != nil {
					t.Fatal(err)
				}
			}
			count, err := RecoverRunnerAnswer(ctx, workspace, queue, "s1", "alice")
			if err != nil {
				t.Fatal(err)
			}
			if change == "rewind" {
				if count != 0 {
					t.Fatal("rewound answer recovered")
				}
				return
			}
			if count != 1 {
				t.Fatalf("recovered=%d", count)
			}
			claims, err := queue.ClaimNew(ctx, "worker", 10)
			if err != nil || len(claims) != 1 {
				t.Fatalf("claims=%v err=%v", claims, err)
			}
			request := claims[0].Request
			if request.RunID != receipt.RunID || request.ExpectedAdmissionLogSeq == nil || *request.ExpectedAdmissionLogSeq != receipt.AdmissionLogSeq || request.Input.BranchTip != receipt.BranchTip {
				t.Fatalf("recovery changed receipt: %+v", request)
			}
			prepared := false
			spec, _ := json.Marshal(request.Input)
			handle, err := queue.StartClaim(ctx, workspace, "worker", 1, claims[0], spec, func(context.Context, []sessions.Entry) error { prepared = true; return nil })
			if err != nil {
				t.Fatal(err)
			}
			allowed := change == "none" || change == "detached_followup" || change == "timing" || change == "event"
			if allowed {
				if handle == nil || !prepared {
					t.Fatal("unchanged admission was blocked")
				}
				if err := handle.EndWithOutcome(ctx, sessions.RunOutcome{Status: "completed"}); err != nil {
					t.Fatal(err)
				}
			} else {
				if handle != nil {
					handle.Close(ctx)
				}
				if handle != nil || prepared {
					t.Fatal("stale answer reached execution")
				}
				history, err := sessions.ReadRootHistoryAt(workspace, "s1")
				if err != nil || history.Entries[len(history.Entries)-1].Kind != "run_rejected" {
					t.Fatalf("missing rejection: %v", err)
				}
			}
			// A repeated recovery delivery of the rejected ID is acknowledged
			// by existing StartClaim terminal handling without executing again.
			handle, err = queue.StartClaim(ctx, workspace, "worker", 1, claims[0], spec,
				func(context.Context, []sessions.Entry) error { t.Fatal("terminal delivery executed twice"); return nil })
			if err != nil || handle != nil {
				t.Fatalf("terminal duplicate: %v %v", handle, err)
			}
			if allowed {
				count, err = RecoverRunnerAnswer(ctx, workspace, queue, "s1", "alice")
				if err != nil || count != 0 {
					t.Fatalf("started answer recovered again: %d %v", count, err)
				}
			}
		})
	}
}
