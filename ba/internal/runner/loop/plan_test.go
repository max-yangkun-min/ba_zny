package loop

import (
	"bytes"
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/plan"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type planBatchModel struct {
	requests []llm.Request
}

func (m *planBatchModel) Complete(_ context.Context, request llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	m.requests = append(m.requests, request)
	if len(m.requests) > 1 {
		return llm.Message{Role: "assistant", Content: "next steps"}, nil
	}
	var calls []llm.ToolCall
	for i, args := range []string{
		`{"plan_id":"p","updates":[{"id":"research","status":"running"}]}`,
		`{"plan_id":"p","updates":[{"id":"draft","status":"running"}]}`,
	} {
		call := llm.ToolCall{ID: []string{"research", "draft"}[i], Type: "function"}
		call.Function.Name, call.Function.Arguments = "plan_mark", args
		calls = append(calls, call)
	}
	return llm.Message{Role: "assistant", ToolCalls: calls}, nil
}

func TestPlanBatchSerializesUpdatesAndReprojectsAfterCompaction(t *testing.T) {
	ctx := context.Background()
	engine, queue, workspace, _ := childRunFixture(t, false)
	writer, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	entry := plan.UpdateEntry(plan.PlanDocument{PlanID: "p", Title: "Annual report", Phase: plan.Executing, Revision: 1,
		Nodes: []plan.PlanNode{{ID: "research", Label: "Research", Status: plan.Pending}, {ID: "draft", Label: "Draft", Status: plan.Pending}}})
	entry.ID, entry.ParentID = "plan-tip", "user-1"
	if _, err = writer.Append(ctx, entry); err != nil {
		t.Fatal(err)
	}
	writer.Close()
	engine.Server = fakeServer{spec: serverapi.RunSpec{
		SessionID: "s1", UserID: "alice", Mode: "executing", Message: json.RawMessage(`"continue"`), MaxTurns: 2,
		Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice","mode":"executing"}`),
	}}
	model, tool := &planBatchModel{}, &fakeTool{}
	engine.Model = model
	engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return tool, nil
	}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "plan-batch", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"continue"`)}})
	if err := engine.Run(ctx, claim); err != nil {
		t.Fatal(err)
	}
	if tool.calls != 0 || len(model.requests) != 2 {
		t.Fatalf("unexpected plan dispatch: model=%d business calls=%d", len(model.requests), tool.calls)
	}
	for _, request := range model.requests {
		message := request.Messages[0].(map[string]any)
		if message["role"] != "system" || message["content"] != "system" {
			t.Fatalf("system prompt changed: %v", message)
		}
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	var updates []plan.PlanDocument
	var contexts []sessions.Entry
	for _, entry := range history.Entries {
		if entry.Kind == "plan_update" {
			updates = append(updates, *plan.ActivePlanFromRecords([]sessions.Entry{entry}))
		}
		if entry.Kind == "context" && entryData(entry)["contribution_name"] == "session:plan" {
			contexts = append(contexts, entry)
		}
	}
	if len(updates) != 3 || updates[1].Revision != 2 || updates[1].Nodes[0].Status != plan.Running || updates[1].Nodes[1].Status != plan.Pending ||
		updates[2].Revision != 3 || updates[2].Nodes[0].Status != plan.Running || updates[2].Nodes[1].Status != plan.Running {
		t.Fatalf("batch lost or reordered a mark: %+v", updates)
	}
	if len(contexts) != 2 || !strings.Contains(entryData(contexts[1])["full_content"].(string), `"revision":3`) {
		t.Fatalf("context replay lost the latest version: %+v", contexts)
	}

	next := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "compaction-plan", Kind: "start"})
	owned, err := queue.StartClaim(ctx, workspace, "runner", 1, next, json.RawMessage(`{"mode":"executing"}`))
	if err != nil || owned == nil {
		t.Fatalf("compaction owner=%v err=%v", owned, err)
	}
	defer owned.Close(ctx)
	if _, err = owned.Append(ctx, sessions.Entry{Kind: "compaction", ID: "compacted-plan", ParentID: history.ActiveBranch,
		Message: json.RawMessage(`{"role":"user","content":"summary"}`), Extra: map[string]json.RawMessage{"data": json.RawMessage(`{"superseded_context_entry_ids":["` + contexts[0].ID + `","` + contexts[1].ID + `"]}`)}}); err != nil {
		t.Fatal(err)
	}
	state := runState{ctx: ctx, handle: owned, spec: serverapi.RunSpec{Mode: "executing"}}
	if err := state.rehydrateAfterCompaction("compacted-plan"); err != nil {
		t.Fatal(err)
	}
	latest, err := owned.History()
	if err != nil {
		t.Fatal(err)
	}
	last := latest.Entries[len(latest.Entries)-1]
	if last.Kind != "context" || last.ParentID != "compacted-plan" || entryData(last)["contribution_name"] != "session:plan" ||
		!strings.Contains(entryData(last)["full_content"].(string), `"revision":3`) {
		t.Fatalf("plan was not reprojected after the cut: %+v", last)
	}
}

func TestOrdinaryExitLeavesDraftUnapprovedAndReleasesLegacyPause(t *testing.T) {
	ctx := context.Background()
	engine, queue, workspace, _ := childRunFixture(t, false)
	writer, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	mode := sessions.ModeChangeEntry("executing", "planning")
	mode.ID, mode.ParentID = "planning-mode", "user-1"
	entry := plan.UpdateEntry(plan.PlanDocument{PlanID: "draft", Title: "Private draft", Phase: plan.Draft, Revision: 1, Nodes: []plan.PlanNode{{ID: "one", Status: plan.Pending}}})
	entry.ID, entry.ParentID = "draft-tip", mode.ID
	end, _ := sessions.RunEndEntry("old", sessions.RunOutcome{Status: "waiting_for_input", PauseToolData: json.RawMessage(`{"name":"builtin:ExitPlanMode","tool_call_id":"old-tool"}`)})
	if _, err = writer.AppendBatch(ctx, []sessions.Entry{mode, entry, end}); err != nil {
		t.Fatal(err)
	}
	writer.Close()
	engine.Server = fakeServer{spec: serverapi.RunSpec{SessionID: "s1", UserID: "alice", Mode: "executing", MaxTurns: 1,
		Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice","mode":"executing"}`)}}
	engine.Model = doneModel{}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "ordinary-exit", Kind: "start", Input: &runner.ChatInput{ModeOverride: "executing", Message: json.RawMessage(`"other work"`)}})
	if err := engine.Run(ctx, claim); err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	branch := history.ActiveBranchEntries()
	doc := plan.ActivePlanFromRecords(branch)
	endRecord := sessions.ActiveBusinessRun(history)
	if doc == nil || doc.Phase != plan.Draft || doc.Revision != 1 || sessions.BranchMode(branch) != "executing" ||
		endRecord == nil || sessions.BusinessRunStatus(*endRecord) != "completed" {
		t.Fatalf("ordinary exit changed the draft or retained pause: doc=%+v last=%+v", doc, endRecord)
	}
}

type planningHookServer struct{ fakeServer }

func (s planningHookServer) PrepareRun(ctx context.Context, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	return fixturePreparedRun(ctx, s, lookup)
}

func (planningHookServer) GetHookConfigs(context.Context, serverapi.Lookup) ([]json.RawMessage, error) {
	return []json.RawMessage{json.RawMessage(`{"hooks":{"ChatStart":[{"hooks":[{"type":"command","command":"exit 1"}]}],"PreToolUse":[{"hooks":[{"type":"command","command":"exit 1"}]}],"Stop":[{"hooks":[{"type":"command","command":"exit 1"}]}]}}`)}, nil
}

type planningHookTool struct {
	fakeTool
	hooks int
}

func (t *planningHookTool) ExecuteHook(context.Context, string, string, time.Duration) (int, string, error) {
	t.hooks++
	return 1, "should never run", nil
}

type draftToolModel struct{ requests []llm.Request }

func (m *draftToolModel) Complete(_ context.Context, request llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	m.requests = append(m.requests, request)
	if len(m.requests) > 1 {
		return llm.Message{Role: "assistant", Content: "请点击确认计划"}, nil
	}
	var calls []llm.ToolCall
	for _, candidate := range []struct{ name, args string }{
		{"Agent", `{"prompt":"run a child"}`}, {"workflow", `{}`}, {"Bash", `{"command":"touch file"}`},
		{"Write", `{"file_path":"notes.txt","content":"bypass"}`}, {"plan_mark", `{"plan_id":"draft","updates":[]}`},
		{"plan_set", `{"title":"Draft","nodes":[{"id":"step","label":"Step","status":"done"}]}`},
	} {
		call := llm.ToolCall{ID: candidate.name, Type: "function"}
		call.Function.Name, call.Function.Arguments = candidate.name, candidate.args
		calls = append(calls, call)
	}
	return llm.Message{Role: "assistant", ToolCalls: calls}, nil
}

func TestPlanningRootRejectsBypassToolsAndHooksAndPersistsDraft(t *testing.T) {
	ctx := context.Background()
	engine, queue, workspace, _ := childRunFixture(t, false)
	service := planningHookServer{fakeServer{spec: serverapi.RunSpec{
		SessionID: "s1", UserID: "alice", Mode: "planning", MaxTurns: 2,
		ToolNames: map[string]string{"Agent": "fork:Agent", "Bash": "builtin:Bash", "workflow": "workflow:run", "Write": "file_ops:Write"},
		Raw:       json.RawMessage(`{"session_id":"s1","user_id":"alice","mode":"planning"}`),
	}}}
	engine.Server = service
	model, tool := &draftToolModel{}, &planningHookTool{}
	engine.Model = model
	opened := 0
	engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		opened++
		return tool, nil
	}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "draft-run", Kind: "start",
		Input: &runner.ChatInput{ModeOverride: "planning", Message: json.RawMessage(`"按这个开始执行"`)}})
	if err := engine.Run(ctx, claim); err != nil {
		t.Fatal(err)
	}
	if opened != 1 || tool.calls != 0 || tool.hooks != 0 || len(model.requests) != 2 || len(model.requests[0].Tools) != 2 {
		t.Fatalf("planning dispatched unexpected work: envs=%d calls=%d hooks=%d requests=%d", opened, tool.calls, tool.hooks, len(model.requests))
	}
	history, err := sessions.ReadRootMetadataAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	branch := history.ActiveBranchEntries()
	doc := plan.ActivePlanFromRecords(branch)
	if doc == nil || doc.Phase != plan.Draft || doc.Nodes[0].Status != plan.Pending || sessions.BranchMode(branch) != "planning" {
		t.Fatalf("text implicitly approved draft: %+v", doc)
	}

	planning := model.requests[len(model.requests)-1]
	service.spec.Mode = "executing"
	service.spec.Raw = json.RawMessage(`{"session_id":"s1","user_id":"alice","mode":"executing"}`)
	engine.Server = service
	approval := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "approval-run", Kind: "start",
		Input: &runner.ChatInput{ModeOverride: "executing", ClientRequestID: "approval-1",
			Message:     json.RawMessage(`"确认并开始执行"`),
			ApprovePlan: &plan.Approval{PlanID: doc.PlanID, Revision: doc.Revision, ExpectedBranchTip: history.ActiveBranch}}})
	if err := engine.Run(ctx, approval); err != nil {
		t.Fatal(err)
	}
	if len(model.requests) != 3 {
		t.Fatalf("approval produced %d model requests", len(model.requests))
	}
	executing := model.requests[2]
	beforeTools, _ := json.Marshal(planning.Tools)
	afterTools, _ := json.Marshal(executing.Tools)
	if !bytes.Equal(beforeTools, afterTools) {
		t.Fatalf("approval changed tools: %s / %s", beforeTools, afterTools)
	}
	if len(executing.Messages) <= len(planning.Messages) {
		t.Fatal("approval did not append to the planning conversation")
	}
	beforeMessages, _ := json.Marshal(planning.Messages)
	afterPrefix, _ := json.Marshal(executing.Messages[:len(planning.Messages)])
	appended, _ := json.Marshal(executing.Messages[len(planning.Messages):])
	if !bytes.Equal(beforeMessages, afterPrefix) || !strings.Contains(string(appended), "当前处于执行模式") ||
		!strings.Contains(string(beforeMessages), "当前处于规划模式") {
		t.Fatalf("approval changed history or omitted mode context: %s", appended)
	}
}
