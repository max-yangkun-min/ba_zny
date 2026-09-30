package loop

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type workflowFixtureServer struct{ childServer }

func (workflowFixtureServer) PrepareWorkflow(context.Context, serverapi.Lookup, string, map[string]any) (serverapi.WorkflowRun, error) {
	return serverapi.WorkflowRun{RunID: "go-0123456789abcdef0123456789abcdef", Command: "python3 main.py"}, nil
}
func (workflowFixtureServer) FinishWorkflow(context.Context, serverapi.Lookup, string) error {
	return nil
}

type workflowFixtureTool struct{ queue runner.Redis }

type cancelledWorkflowTool struct{}

func (cancelledWorkflowTool) Close() error { return nil }
func (cancelledWorkflowTool) Call(context.Context, string, string, string, map[string]any) ToolResult {
	return ToolResult{}
}
func (cancelledWorkflowTool) ExecuteWorkflow(ctx context.Context, _ serverapi.WorkflowRun, _ string, _ func(map[string]any)) ToolResult {
	<-ctx.Done()
	return ToolResult{Interrupted: true}
}

func (workflowFixtureTool) Close() error { return nil }
func (workflowFixtureTool) Call(context.Context, string, string, string, map[string]any) ToolResult {
	return ToolResult{Output: "child tool"}
}
func (w workflowFixtureTool) ExecuteWorkflow(ctx context.Context, run serverapi.WorkflowRun, _ string, emit func(map[string]any)) ToolResult {
	emit(map[string]any{"event": "step", "step_id": "1", "desc": "work", "kind": "agent"})
	command := runner.Command{ID: "workflow-command-1", Kind: "workflow_agent"}
	command.Payload, _ = json.Marshal(workflowAgentCommand{WorkflowRunID: run.RunID, SessionID: "s1", UserID: "alice",
		Prompt: "do work", Description: "step", MaxTurns: 5})
	if _, err := w.queue.SendCommand(ctx, "s1", command); err != nil {
		return ToolResult{Output: err.Error(), IsError: true}
	}
	response, err := w.queue.Client.BLPop(ctx, 5*time.Second, "workflow:agent:"+command.ID).Result()
	if err != nil {
		return ToolResult{Output: err.Error(), IsError: true}
	}
	var result struct {
		Output  string `json:"output"`
		IsError bool   `json:"is_error"`
	}
	_ = json.Unmarshal([]byte(response[1]), &result)
	return ToolResult{Output: "workflow: " + result.Output, IsError: result.IsError}
}

func TestWorkflowCallbackRunsChildUnderParentWriter(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	engine.Server = workflowFixtureServer{engine.Server.(childServer)}
	engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return workflowFixtureTool{queue}, nil
	}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"})
	handle, err := queue.StartClaim(context.Background(), workspace, "runner-1", 2, claim, []byte(`{"session_id":"s1"}`))
	if err != nil {
		t.Fatal(err)
	}
	tool := workflowFixtureTool{queue}
	result := engine.runWorkflow(context.Background(), handle, tool, engine.Server.(workflowFixtureServer).spec,
		serverapi.Credential{}, nil, "r1", "user-1", []any{map[string]any{"role": "user", "content": "start"}},
		"workflow-call", map[string]any{"name": "work"})
	if result.IsError || result.Output != "workflow: child done" {
		t.Fatalf("workflow result: %+v", result)
	}
	if err := handle.End(context.Background(), "completed", ""); err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	started, ended := false, false
	for _, entry := range history.Entries {
		started = started || entry.Kind == "loop_started"
		ended = ended || entry.Kind == "loop_ended"
	}
	if !started || !ended {
		t.Fatalf("workflow child boundaries missing: %#v", history.Entries)
	}
	events, err := queue.Client.XRange(context.Background(), "sess:{s1}:evt", "-", "+").Result()
	if err != nil {
		t.Fatal(err)
	}
	kinds := map[string]bool{}
	var liveWorkflow []projections.Event
	for _, event := range events {
		encoded, _ := event.Values["payload"].(string)
		var value runner.Event
		if json.Unmarshal([]byte(encoded), &value) == nil {
			if value.Kind == "workflow:run:start" || value.Kind == "workflow:run:end" ||
				value.Kind == "agent:start" || value.Kind == "agent:end" {
				t.Fatalf("workflow fact bypassed durable record: %s", value.Kind)
			}
			kinds[value.Kind] = true
			var record map[string]any
			if json.Unmarshal(value.Payload, &record) == nil {
				for _, derived := range projections.EventsFromRecord(record) {
					kinds[derived.Type] = true
					if derived.Type == "workflow:run:start" || derived.Type == "workflow:run:end" {
						liveWorkflow = append(liveWorkflow, derived)
					}
				}
			}
		}
	}
	for _, kind := range []string{"workflow:run:start", "workflow:step", "workflow:run:end", "agent:start", "agent:end"} {
		if !kinds[kind] {
			t.Fatalf("missing live event %s: %v", kind, kinds)
		}
	}
	historyTurns, historyEvents, err := projections.NewBuilder(projections.BuilderOptions{}).FromHistoryWithEvents(history)
	if err != nil {
		t.Fatal(err)
	}
	childNotices := map[string]bool{}
	for _, turn := range historyTurns {
		for _, block := range turn.Blocks {
			if content, ok := block.Content.(map[string]any); ok {
				if name, ok := content["notification_type"].(string); ok {
					childNotices[name] = true
				}
			}
		}
	}
	if !childNotices["agent:start"] || !childNotices["agent:end"] {
		t.Fatalf("child lifecycle missing from selected history: %v", childNotices)
	}
	var historicalWorkflow []projections.Event
	for _, event := range historyEvents {
		if event.Type == "workflow:run:start" || event.Type == "workflow:run:end" {
			historicalWorkflow = append(historicalWorkflow, event)
		}
	}
	left, _ := json.Marshal(liveWorkflow)
	right, _ := json.Marshal(historicalWorkflow)
	if string(left) != string(right) {
		t.Fatalf("workflow live=%s history=%s", left, right)
	}
}

func TestWorkflowRejectsUnmatchedCallbackAndRemovesIt(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	engine.Server = workflowFixtureServer{engine.Server.(childServer)}
	engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return workflowFixtureTool{queue}, nil
	}
	bad := runner.Command{ID: "expired-workflow", Kind: "workflow_agent"}
	bad.Payload, _ = json.Marshal(workflowAgentCommand{WorkflowRunID: "go-ffffffffffffffffffffffffffffffff", SessionID: "s1", UserID: "alice"})
	if _, err := queue.SendCommand(context.Background(), "s1", bad); err != nil {
		t.Fatal(err)
	}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"})
	handle, err := queue.StartClaim(context.Background(), workspace, "runner-1", 2, claim, []byte(`{"session_id":"s1"}`))
	if err != nil {
		t.Fatal(err)
	}
	result := engine.runWorkflow(context.Background(), handle, workflowFixtureTool{queue}, engine.Server.(workflowFixtureServer).spec,
		serverapi.Credential{}, nil, "r1", "user-1", nil, "workflow-call", map[string]any{"name": "work"})
	if result.IsError {
		t.Fatalf("workflow result: %+v", result)
	}
	reply, err := queue.Client.LRange(context.Background(), "workflow:agent:"+bad.ID, 0, -1).Result()
	if err != nil || len(reply) != 1 {
		t.Fatalf("unmatched callback reply: %v, %v", reply, err)
	}
	var response struct {
		IsError bool `json:"is_error"`
	}
	if json.Unmarshal([]byte(reply[0]), &response) != nil || !response.IsError {
		t.Fatalf("unmatched callback was accepted: %s", reply[0])
	}
	if count, err := queue.Client.XLen(context.Background(), "sess:{s1}:cmd").Result(); err != nil || count != 0 {
		t.Fatalf("unmatched callback remained in command stream: %d, %v", count, err)
	}
}

func TestCancelledWorkflowPublishesEnd(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	engine.Server = workflowFixtureServer{engine.Server.(childServer)}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"})
	handle, err := queue.StartClaim(context.Background(), workspace, "runner-1", 2, claim, []byte(`{"session_id":"s1"}`))
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	result := engine.runWorkflow(ctx, handle, cancelledWorkflowTool{}, engine.Server.(workflowFixtureServer).spec,
		serverapi.Credential{}, nil, "r1", "user-1", nil, "workflow-call", map[string]any{"name": "work"})
	if !result.Interrupted {
		t.Fatalf("workflow result=%+v", result)
	}
	if err := handle.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	events, err := queue.Client.XRange(context.Background(), "sess:{s1}:evt", "-", "+").Result()
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range events {
		encoded, _ := item.Values["payload"].(string)
		var event runner.Event
		if json.Unmarshal([]byte(encoded), &event) != nil || event.Kind != "workflow_run_ended" {
			continue
		}
		var record map[string]any
		if json.Unmarshal(event.Payload, &record) == nil && len(projections.EventsFromRecord(record)) == 1 &&
			projections.EventsFromRecord(record)[0].Payload["status"] == "cancelled" {
			return
		}
	}
	t.Fatal("cancelled workflow end event was lost")
}
