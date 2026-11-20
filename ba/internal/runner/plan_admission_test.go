package runner

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/plan"
)

func TestApprovalCommitsOnceAndRecoversAcrossOwnerLoss(t *testing.T) {
	ctx := context.Background()
	queue, closeQueue := redisFixture(t)
	defer closeQueue()
	workspace, _ := historyFixture(t)
	writer, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = writer.Append(ctx, sessions.Entry{Kind: "session_header", ID: "s1"}); err != nil {
		t.Fatal(err)
	}
	draft := plan.UpdateEntry(plan.PlanDocument{PlanID: "draft", Revision: 1, Phase: plan.Draft, Nodes: []plan.PlanNode{{ID: "one", Status: plan.Pending}}})
	draft.ID = "draft-tip"
	if _, err = writer.Append(ctx, draft); err != nil {
		t.Fatal(err)
	}
	writer.Close()

	spec := json.RawMessage(`{"session_id":"s1","user_id":"u1","mode":"executing","branch_tip":"draft-tip"}`)
	approval := &ChatInput{ModeOverride: "executing", ClientRequestID: "request-1",
		ApprovePlan: &plan.Approval{PlanID: "draft", Revision: 1, ExpectedBranchTip: "draft-tip"}}
	start := func(rid string, input *ChatInput) *RunHandle {
		t.Helper()
		req := RunRequest{Kind: "start", SessionID: "s1", UserID: "u1", RunID: rid, Input: input}
		if _, err := queue.SubmitRun(ctx, req); err != nil {
			t.Fatal(err)
		}
		claims, err := queue.ClaimNew(ctx, "owner", 1)
		if err != nil || len(claims) != 1 {
			t.Fatalf("claims=%v err=%v", claims, err)
		}
		handle, err := queue.StartClaim(ctx, workspace, "owner", 1, claims[0], spec)
		if err != nil {
			t.Fatal(err)
		}
		return handle
	}
	handle := start("first", approval)
	if handle == nil {
		t.Fatal("approval was not started")
	}
	history, err := handle.History()
	if err != nil {
		t.Fatal(err)
	}
	write := history.Entries[len(history.Entries)-3:]
	if write[0].Kind != "run_start" || write[1].Kind != "mode_change" || write[2].Kind != "plan_update" ||
		write[1].ParentID != draft.ID || write[2].ParentID != write[1].ID || write[2].LogSeq != write[0].LogSeq+2 {
		t.Fatalf("approval was not committed in one chain: %+v", write)
	}
	if got := plan.ActivePlanFromRecords(history.ActiveBranchEntries()); got == nil || got.Phase != plan.Executing || got.Revision != 2 {
		t.Fatalf("active plan=%+v", got)
	}
	evidence, err := sessions.ReadRequestEvidenceAt(workspace, "s1", approval.ClientRequestID)
	if err != nil || evidence.Status != "consumed" || evidence.ExecutionID != "first" {
		t.Fatalf("approval ownership=%+v err=%v", evidence, err)
	}

	// Release the lost owner without a terminal or user message. Recover from
	// the journal's original run ID, rather than minting another approval.
	if err := handle.Close(ctx); err != nil {
		t.Fatal(err)
	}
	request, err := RecoveryRequest(history)
	if err != nil {
		t.Fatal(err)
	}
	recovered, err := queue.StartClaim(ctx, workspace, "replacement", 1, PendingRun{Request: request}, spec)
	if err != nil || recovered == nil || !recovered.Recovering {
		t.Fatalf("recovery=%+v err=%v", recovered, err)
	}
	if err = recovered.EndWithOutcome(ctx, sessions.RunOutcome{Status: "completed"}); err != nil {
		t.Fatal(err)
	}

	if retry := start("retry", approval); retry != nil {
		t.Fatal("same request was run twice")
	}
	second := *approval
	second.ClientRequestID = "request-2"
	if duplicate := start("independent-click", &second); duplicate != nil {
		t.Fatal("stale second click admitted")
	}
	history, err = sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	count := 0
	for _, entry := range history.Entries {
		if entry.Kind == "plan_update" {
			count++
		}
	}
	if count != 2 || string(history.Entries[len(history.Entries)-1].Extra["reason"]) != `"plan_changed"` {
		t.Fatalf("approval repeated or wrong rejection: count=%d entries=%+v", count, history.Entries)
	}
}

func TestApprovalChecksBranchRevisionAndInputBeforeCommit(t *testing.T) {
	draft := plan.UpdateEntry(plan.PlanDocument{PlanID: "draft", Revision: 2, Phase: plan.Draft})
	draft.ID = "actual"
	for _, input := range []ChatInput{
		{ModeOverride: "executing", ClientRequestID: "r", ApprovePlan: &plan.Approval{PlanID: "draft", Revision: 2, ExpectedBranchTip: "older-branch"}},
		{ModeOverride: "executing", ClientRequestID: "r", ApprovePlan: &plan.Approval{PlanID: "draft", Revision: 1, ExpectedBranchTip: "actual"}},
		{ModeOverride: "executing", ClientRequestID: "r", BranchTip: "actual", ApprovePlan: &plan.Approval{PlanID: "draft", Revision: 2, ExpectedBranchTip: "actual"}},
		{ModeOverride: "executing", ClientRequestID: "r", WhatIf: json.RawMessage(`{"from_step":1}`), ApprovePlan: &plan.Approval{PlanID: "draft", Revision: 2, ExpectedBranchTip: "actual"}},
	} {
		if records, consumed, err := approvalRecords([]sessions.Entry{draft}, &input, "run"); len(records) != 0 || consumed || err == nil {
			t.Fatalf("invalid input=%+v records=%+v err=%v", input, records, err)
		}
	}
}

func TestPlanHistoryImportPreservesGraph(t *testing.T) {
	ctx := context.Background()
	source, root := historyFixture(t)
	writer, err := sessions.OpenWriter(source, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	draft := plan.UpdateEntry(plan.PlanDocument{PlanID: "p", Title: "Report", Revision: 1, Phase: plan.Draft, Nodes: []plan.PlanNode{
		{ID: "stage", Label: "Stage"},
		{ID: "input", Label: "Input", ParentID: "stage", Status: plan.Pending},
		{ID: "report", Label: "Report", Status: plan.Pending, DependsOn: []string{"stage"}, AgentRef: &plan.PlanAgentRef{Agent: "/root/reviewer", RequestID: "receipt"}},
	}})
	draft.ID = "plan"
	if _, err := writer.AppendBatch(ctx, []sessions.Entry{{Kind: "session_header", ID: "s1"}, draft}); err != nil {
		t.Fatal(err)
	}
	writer.Close()
	exported, err := os.ReadFile(filepath.Join(root, "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	target, _ := historyFixture(t)
	importer, err := sessions.OpenWriter(target, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer importer.Close()
	if _, err := importer.ImportHistory(ctx, exported, nil); err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadRootMetadataAt(target, "s1")
	if err != nil {
		t.Fatal(err)
	}
	doc := plan.ActivePlanFromRecords(history.ActiveBranchEntries())
	got, _ := json.Marshal(doc)
	if string(got) != string(draft.Extra["data"]) {
		t.Fatalf("import changed the graph: %s", got)
	}
}
