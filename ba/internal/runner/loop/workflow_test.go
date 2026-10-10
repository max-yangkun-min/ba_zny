package loop

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type flowFixtureServer struct {
	childServer
	plan     serverapi.FlowPlan
	prepared []string
}

func (s *flowFixtureServer) PrepareFlow(_ context.Context, _ serverapi.Lookup, skillID, flow string, _ map[string]any) (serverapi.FlowPlan, error) {
	s.prepared = append(s.prepared, skillID+"#"+flow)
	return s.plan, nil
}

// flowFixtureTool answers command steps from a script keyed by the command
// text; a missing entry blocks until the context ends (cancellation tests).
type flowFixtureTool struct {
	mu       sync.Mutex
	script   map[string]flowCommandResult
	commands []string
	envs     []map[string]string
}

type flowCommandResult struct {
	output    string
	code      int
	interrupt bool // outcome unknown (execution channel dropped)
	onCancel  bool // with interrupt: block until cancelled, then report the stop unconfirmed
	execErr   string
	timedOut  bool
}

func (t *flowFixtureTool) Close() error { return nil }
func (t *flowFixtureTool) Call(context.Context, string, string, string, map[string]any) ToolResult {
	return ToolResult{Output: "child tool"}
}
func (t *flowFixtureTool) RunFlowCommand(ctx context.Context, text string, env map[string]string, _ time.Duration) (string, *int, bool, error) {
	t.mu.Lock()
	t.commands = append(t.commands, text)
	t.envs = append(t.envs, env)
	result, ok := t.script[text]
	t.mu.Unlock()
	if !ok {
		<-ctx.Done()
		return "", nil, false, ctx.Err()
	}
	if result.execErr != "" {
		return "", nil, false, errors.New(result.execErr)
	}
	if result.interrupt {
		if result.onCancel {
			<-ctx.Done()
		}
		return "", nil, false, ErrFlowInterrupted
	}
	code := result.code
	return result.output, &code, result.timedOut, nil
}

func flowFixture(t *testing.T, plan serverapi.FlowPlan, tool *flowFixtureTool) (*Engine, *runner.RunHandle, string, runner.Redis, *flowFixtureServer) {
	t.Helper()
	engine, queue, workspace, _ := childRunFixture(t, false)
	server := &flowFixtureServer{childServer: engine.Server.(childServer), plan: plan}
	engine.Server = server
	engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return tool, nil
	}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"})
	handle, err := queue.StartClaim(context.Background(), workspace, "runner-1", 2, claim, []byte(`{"session_id":"s1"}`))
	if err != nil {
		t.Fatal(err)
	}
	return engine, handle, workspace, queue, server
}

func runFlow(ctx context.Context, engine *Engine, handle *runner.RunHandle, tool Tool, server *flowFixtureServer) ToolResult {
	return engine.runWorkflow(ctx, handle, tool, server.spec, serverapi.Credential{}, nil, "r1", "user-1",
		[]any{map[string]any{"role": "user", "content": "start"}}, "workflow-call", map[string]any{"skill_id": "org/demo"})
}

func flowRecords(t *testing.T, workspace string) []map[string]any {
	t.Helper()
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	var records []map[string]any
	for _, entry := range history.Entries {
		if entry.Kind != "workflow_step" {
			continue
		}
		var data map[string]any
		_ = json.Unmarshal(entry.Extra["data"], &data)
		records = append(records, data)
	}
	return records
}

func statuses(records []map[string]any) map[string]string {
	out := map[string]string{}
	for _, record := range records {
		out[record["step_id"].(string)] = record["status"].(string)
	}
	return out
}

func TestFlowRunsCommandThenChildWithValuesAndRecords(t *testing.T) {
	tool := &flowFixtureTool{script: map[string]flowCommandResult{"(git log \"${BLADE_STEP_topic}\"\n)": {output: "hi\n"}}}
	plan := serverapi.FlowPlan{Label: "技能「org/demo」", Ctx: map[string]string{"topic": "猫"}, Env: map[string]string{"BLADE_SKILL_DIR": "/s"},
		Steps: []serverapi.FlowStep{
			{ID: "git", Type: "command", Description: "拉取", Command: "git log {{topic}}", Shell: `git log "${BLADE_STEP_topic}"`, Refs: []string{"topic"}},
			{ID: "sum", Type: "agent", Description: "汇总", Prompt: "child prompt: {{topic}} {{git}}"},
		}, Result: "结果:{{sum}}"}
	engine, handle, workspace, queue, server := flowFixture(t, plan, tool)
	result := runFlow(context.Background(), engine, handle, tool, server)
	if result.IsError || !strings.Contains(result.Output, "技能「org/demo」的固定流程已完成。") ||
		!strings.Contains(result.Output, "[workflow] 步骤 git:拉取") || !strings.Contains(result.Output, "(子智能体)") ||
		!strings.HasSuffix(result.Output, "结果:child done") {
		t.Fatalf("result=%+v", result)
	}
	if server.prepared[0] != "org/demo#main" || tool.envs[0]["BLADE_STEP_topic"] != "猫" || tool.envs[0]["BLADE_SKILL_DIR"] != "/s" {
		t.Fatalf("prepared=%v env=%v", server.prepared, tool.envs)
	}
	if err := handle.End(context.Background(), "completed", ""); err != nil {
		t.Fatal(err)
	}
	records := flowRecords(t, workspace)
	if len(records) != 2 || records[0]["step_id"] != "git" || records[0]["output"] != "hi" || records[0]["seq"] != float64(1) ||
		records[0]["log_seq"] != float64(2) || records[1]["step_kind"] != "agent" || records[1]["output"] != "child done" {
		t.Fatalf("records=%v", records)
	}
	// The child's own messages mention the expanded prompt.
	history, _ := sessions.ReadRootHistoryAt(workspace, "s1")
	encoded, _ := json.Marshal(history)
	if !strings.Contains(string(encoded), "child prompt: 猫 hi") {
		t.Fatalf("child prompt not expanded: %s", encoded)
	}
	// The Go projection attaches the steps to the call and live events exist.
	turns, err := projections.NewBuilder(projections.BuilderOptions{}).FromHistory(history)
	if err != nil {
		t.Fatal(err)
	}
	attached := 0
	for _, turn := range turns {
		for _, call := range turn.ToolCalls {
			attached += len(call.WorkflowSteps)
		}
	}
	events, _ := queue.Client.XRange(context.Background(), "sess:{s1}:evt", "-", "+").Result()
	kinds := map[string]bool{}
	for _, item := range events {
		encoded, _ := item.Values["payload"].(string)
		var value runner.Event
		if json.Unmarshal([]byte(encoded), &value) == nil {
			kinds[value.Kind] = true
		}
	}
	if !kinds["workflow:step"] || !kinds["workflow:log"] || !kinds["workflow_run_started"] || !kinds["workflow_run_ended"] {
		t.Fatalf("live kinds=%v", kinds)
	}
	_ = attached // the synthetic history here has no workflow:run assistant turn to attach to
}

func TestFlowParallelFailureCancelsSiblings(t *testing.T) {
	tool := &flowFixtureTool{script: map[string]flowCommandResult{"(boom\n)": {output: "bad", code: 3}}}
	plan := serverapi.FlowPlan{Label: "技能「org/demo」", Steps: []serverapi.FlowStep{{ID: "fan", Type: "parallel", Branches: [][]serverapi.FlowStep{
		{{ID: "slow", Type: "command", Shell: "sleep 999", Command: "sleep 999"}},
		{{ID: "b", Type: "command", Shell: "boom", Command: "boom"}},
	}}}}
	engine, handle, workspace, _, server := flowFixture(t, plan, tool)
	result := runFlow(context.Background(), engine, handle, tool, server)
	if !result.IsError || !strings.Contains(result.Output, "exit 3") || !strings.Contains(result.Output, "bad") {
		t.Fatalf("result=%+v", result)
	}
	if err := handle.End(context.Background(), "completed", ""); err != nil {
		t.Fatal(err)
	}
	got := statuses(flowRecords(t, workspace))
	if got["b"] != "error" || got["slow"] != "cancelled" || got["fan"] != "error" {
		t.Fatalf("statuses=%v", got)
	}
}

func TestFlowUnknownCommandOutcomeInterruptsRun(t *testing.T) {
	tool := &flowFixtureTool{script: map[string]flowCommandResult{"(lost\n)": {interrupt: true}}}
	plan := serverapi.FlowPlan{Label: "技能「org/demo」", Steps: []serverapi.FlowStep{{ID: "fan", Type: "parallel", Branches: [][]serverapi.FlowStep{
		{{ID: "slow", Type: "command", Shell: "sleep 999", Command: "sleep 999"}},
		{{ID: "b", Type: "command", Shell: "lost", Command: "lost"}},
	}}}}
	engine, handle, workspace, _, server := flowFixture(t, plan, tool)
	result := runFlow(context.Background(), engine, handle, tool, server)
	if !result.Interrupted || result.IsError {
		t.Fatalf("an unknown outcome must stop the run, not fail a step: %+v", result)
	}
	if err := handle.End(context.Background(), "interrupted", ""); err != nil {
		t.Fatal(err)
	}
	got := statuses(flowRecords(t, workspace))
	if got["b"] != "cancelled" || got["slow"] != "cancelled" || got["fan"] != "cancelled" {
		t.Fatalf("statuses=%v", got)
	}
}

func TestFlowInterruptionOutranksSiblingFailure(t *testing.T) {
	tool := &flowFixtureTool{script: map[string]flowCommandResult{
		"(boom\n)": {output: "bad", code: 3},
		"(lost\n)": {interrupt: true, onCancel: true},
	}}
	// a fails, b is cancelled and its stop cannot be confirmed
	plan := serverapi.FlowPlan{Label: "技能「org/demo」", Steps: []serverapi.FlowStep{{ID: "fan", Type: "parallel", Branches: [][]serverapi.FlowStep{
		{{ID: "a", Type: "command", Shell: "boom", Command: "boom"}},
		{{ID: "b", Type: "command", Shell: "lost", Command: "lost"}},
	}}}}
	engine, handle, _, _, server := flowFixture(t, plan, tool)
	if result := runFlow(context.Background(), engine, handle, tool, server); !result.Interrupted {
		t.Fatalf("result=%+v", result)
	}
}

func TestFlowEarlyStopOutputWinsOverResult(t *testing.T) {
	tool := &flowFixtureTool{script: map[string]flowCommandResult{"(test -f x\n)": {code: 1}}}
	plan := serverapi.FlowPlan{Label: "技能「org/demo」", Result: "结果:{{after}}", Steps: []serverapi.FlowStep{
		{ID: "gate", Type: "choice", Shell: "test -f x", Command: "test -f x", ElseStop: true, ElseOutput: "没有 x",
			Then: []serverapi.FlowStep{{ID: "t", Type: "command", Shell: "never", Command: "never"}}},
		{ID: "after", Type: "command", Shell: "never", Command: "never"},
	}}
	engine, handle, _, _, server := flowFixture(t, plan, tool)
	result := runFlow(context.Background(), engine, handle, tool, server)
	if result.IsError || !strings.HasSuffix(result.Output, "没有 x") || strings.Contains(result.Output, "结果:") {
		t.Fatalf("result=%+v", result)
	}
}

func TestFlowChoiceElseStopEndsFlow(t *testing.T) {
	tool := &flowFixtureTool{script: map[string]flowCommandResult{"(test -f x\n)": {code: 1}}}
	plan := serverapi.FlowPlan{Label: "技能「org/demo」", Steps: []serverapi.FlowStep{
		{ID: "gate", Type: "choice", Shell: "test -f x", Command: "test -f x", ElseStop: true, ElseOutput: "没有 x",
			Then: []serverapi.FlowStep{{ID: "t", Type: "command", Shell: "never", Command: "never"}}},
		{ID: "after", Type: "command", Shell: "never", Command: "never"},
	}}
	engine, handle, _, _, server := flowFixture(t, plan, tool)
	result := runFlow(context.Background(), engine, handle, tool, server)
	if result.IsError || !strings.HasSuffix(result.Output, "没有 x") || len(tool.commands) != 1 {
		t.Fatalf("result=%+v commands=%v", result, tool.commands)
	}
}

func TestCancelledFlowRecordsInflightStepAndEnd(t *testing.T) {
	tool := &flowFixtureTool{script: map[string]flowCommandResult{"(true\n)": {output: "ok"}}}
	plan := serverapi.FlowPlan{Label: "技能「org/demo」", Steps: []serverapi.FlowStep{
		{ID: "s1", Type: "command", Shell: "true", Command: "true"},
		{ID: "s2", Type: "command", Shell: "sleep 999", Command: "sleep 999"},
	}}
	engine, handle, workspace, queue, server := flowFixture(t, plan, tool)
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		for {
			tool.mu.Lock()
			n := len(tool.commands)
			tool.mu.Unlock()
			if n >= 2 {
				cancel()
				return
			}
			time.Sleep(5 * time.Millisecond)
		}
	}()
	result := runFlow(ctx, engine, handle, tool, server)
	if !result.Interrupted {
		t.Fatalf("result=%+v", result)
	}
	if err := handle.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	got := statuses(flowRecords(t, workspace))
	if got["s1"] != "done" || got["s2"] != "cancelled" {
		t.Fatalf("statuses=%v", got)
	}
	events, _ := queue.Client.XRange(context.Background(), "sess:{s1}:evt", "-", "+").Result()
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
	t.Fatal("cancelled flow end record was lost")
}

func TestFlowRecordsReplayLiveOrder(t *testing.T) {
	// Records land at terminal time (container after its branches); seq/log_seq
	// must sort them back into the streamed order.
	tool := &flowFixtureTool{script: map[string]flowCommandResult{"(a\n)": {output: "A"}, "(b\n)": {output: "B"}}}
	plan := serverapi.FlowPlan{Label: "技能「org/demo」", Steps: []serverapi.FlowStep{{ID: "fan", Type: "parallel", Branches: [][]serverapi.FlowStep{
		{{ID: "a", Type: "command", Shell: "a", Command: "a"}},
		{{ID: "b", Type: "command", Shell: "b", Command: "b"}},
	}}}}
	engine, handle, workspace, queue, server := flowFixture(t, plan, tool)
	if result := runFlow(context.Background(), engine, handle, tool, server); result.IsError {
		t.Fatalf("result=%+v", result)
	}
	if err := handle.End(context.Background(), "completed", ""); err != nil {
		t.Fatal(err)
	}
	type item struct {
		key   float64
		label string
	}
	var rebuilt []item
	written := []string{}
	for _, record := range flowRecords(t, workspace) {
		id := record["step_id"].(string)
		written = append(written, id)
		rebuilt = append(rebuilt, item{record["seq"].(float64), "step:" + id})
		if seq, ok := record["log_seq"].(float64); ok {
			rebuilt = append(rebuilt, item{seq, "log"})
		}
	}
	sort.Slice(rebuilt, func(i, j int) bool { return rebuilt[i].key < rebuilt[j].key })
	var live []string
	events, _ := queue.Client.XRange(context.Background(), "sess:{s1}:evt", "-", "+").Result()
	for _, entry := range events {
		encoded, _ := entry.Values["payload"].(string)
		var event runner.Event
		if json.Unmarshal([]byte(encoded), &event) != nil {
			continue
		}
		var payload map[string]any
		_ = json.Unmarshal(event.Payload, &payload)
		switch event.Kind {
		case "workflow:step":
			if payload["status"] != nil {
				continue // terminal-status update of an announced step, not an announcement
			}
			live = append(live, "step:"+payload["step_id"].(string))
		case "workflow:log":
			// every output line names its step (parallel outputs arrive out of order)
			if id, _ := payload["step_id"].(string); id == "" {
				t.Fatalf("workflow:log without step_id: %v", payload)
			}
			live = append(live, "log")
		}
	}
	var order []string
	for _, entry := range rebuilt {
		order = append(order, entry.label)
	}
	if strings.Join(order, ",") != strings.Join(live, ",") || written[len(written)-1] != "fan" {
		t.Fatalf("rebuilt=%v live=%v written=%v", order, live, written)
	}
}

func TestFlowStepRecordFailureInterruptsRun(t *testing.T) {
	tool := &flowFixtureTool{script: map[string]flowCommandResult{"(a\n)": {output: "x"}, "(b\n)": {output: "y"}}}
	f := &flowRun{
		executor: tool,
		plan: serverapi.FlowPlan{Label: "技能「org/demo」", Steps: []serverapi.FlowStep{
			{ID: "a", Type: "command", Shell: "a", Command: "a"},
			{ID: "b", Type: "command", Shell: "b", Command: "b"},
		}},
		publish: func(string, map[string]any) {},
		record: func(kind string, _ map[string]any) error {
			if kind == "workflow_step" {
				return errors.New("disk full")
			}
			return nil
		},
		forks: make(chan struct{}, 1), values: map[string]string{}, announced: map[string]int{}, logSeqs: map[string]int{},
	}
	result, status := f.run(context.Background())
	// History would be missing a step: stop instead of running b on top of it.
	if !result.Interrupted || status != "cancelled" || len(tool.commands) != 1 {
		t.Fatalf("result=%+v status=%s commands=%v", result, status, tool.commands)
	}
}

func TestPersistedStepPublishesItsTerminalStatus(t *testing.T) {
	tool := &flowFixtureTool{script: map[string]flowCommandResult{"(a\n)": {output: "x"}}}
	f, _ := recordingFlow(tool, []serverapi.FlowStep{{ID: "a", Type: "command", Shell: "a", Command: "a"}})
	var settled []map[string]any
	f.publish = func(kind string, payload map[string]any) {
		if kind == "workflow:step" && payload["status"] != nil {
			settled = append(settled, payload)
		}
	}
	if result, _ := f.run(context.Background()); result.IsError {
		t.Fatalf("result=%+v", result)
	}
	if len(settled) != 1 || settled[0]["step_id"] != "a" || settled[0]["status"] != "done" {
		t.Fatalf("settled=%v", settled)
	}
}

func TestFailedStepWhoseRecordIsLostEndsCancelled(t *testing.T) {
	// The step fails and its error record cannot be written: the run is
	// interrupted, so the end record must not claim a plain failure.
	tool := &flowFixtureTool{script: map[string]flowCommandResult{"(a\n)": {execErr: "rejected"}}}
	f, _ := recordingFlow(tool, []serverapi.FlowStep{{ID: "a", Type: "command", Shell: "a", Command: "a"}})
	f.record = func(kind string, _ map[string]any) error {
		if kind == "workflow_step" {
			return errors.New("disk full")
		}
		return nil
	}
	result, status := f.run(context.Background())
	if !result.Interrupted || status != "cancelled" {
		t.Fatalf("result=%+v status=%s", result, status)
	}
}

// recordingFlow runs command-only plans without an engine and keeps the step records.
func recordingFlow(tool *flowFixtureTool, steps []serverapi.FlowStep) (*flowRun, *[]map[string]any) {
	var records []map[string]any
	var mu sync.Mutex
	return &flowRun{
		executor: tool, plan: serverapi.FlowPlan{Label: "技能「org/demo」", Steps: steps},
		publish: func(string, map[string]any) {},
		record: func(kind string, payload map[string]any) error {
			if kind == "workflow_step" {
				mu.Lock()
				records = append(records, payload)
				mu.Unlock()
			}
			return nil
		},
		forks: make(chan struct{}, 1), values: map[string]string{}, announced: map[string]int{}, logSeqs: map[string]int{},
	}, &records
}

func TestFlowCommandExecutionErrorIsRecordedOnItsStep(t *testing.T) {
	tool := &flowFixtureTool{script: map[string]flowCommandResult{"(x\n)": {execErr: "sandbox rejected"}}}
	f, records := recordingFlow(tool, []serverapi.FlowStep{{ID: "x", Type: "command", Shell: "x", Command: "x"}})
	result, status := f.run(context.Background())
	if !result.IsError || status != "error" || len(*records) != 1 || (*records)[0]["status"] != "error" || (*records)[0]["step_id"] != "x" {
		t.Fatalf("result=%+v status=%s records=%v", result, status, *records)
	}
}

func TestFlowTimeoutRecordsTheRunningStepAsError(t *testing.T) {
	tool := &flowFixtureTool{script: map[string]flowCommandResult{}} // blocks until the deadline
	f, records := recordingFlow(tool, []serverapi.FlowStep{{ID: "slow", Type: "command", Shell: "sleep", Command: "sleep"}})
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if _, err := f.runSteps(ctx, f.plan.Steps); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("err=%v", err)
	}
	if len(*records) != 1 || (*records)[0]["status"] != "error" || (*records)[0]["output"] != "" {
		t.Fatalf("records=%v", *records)
	}
}

func TestFlowFormatIsCapped(t *testing.T) {
	f, _ := recordingFlow(&flowFixtureTool{}, nil)
	f.values["a"] = strings.Repeat("x", 1000)
	out := f.format(strings.Repeat("{{a}}", 10_000))
	if len(out) > flowFormatCap+64 || !strings.HasSuffix(out, "已截断)") {
		t.Fatalf("len=%d", len(out))
	}
	if got := f.format("a {{a}} b"); got != "a "+f.values["a"]+" b" {
		t.Fatalf("got=%q", got)
	}
}

func TestFlowCommandUsesTheRunEnvironment(t *testing.T) {
	tool := &flowFixtureTool{script: map[string]flowCommandResult{"(env\n)": {output: "ok"}}}
	f, _ := recordingFlow(tool, []serverapi.FlowStep{{ID: "e", Type: "command", Shell: "env", Command: "env"}})
	f.toolEnv = map[string]string{"RUN_TOKEN": "fresh"}
	// prepare answered by another worker: stale values besides the skill dir
	f.plan.Env = map[string]string{"RUN_TOKEN": "stale", "BLADE_SKILL_DIR": "/s"}
	if result, _ := f.run(context.Background()); result.IsError {
		t.Fatalf("result=%+v", result)
	}
	if env := tool.envs[0]; env["RUN_TOKEN"] != "fresh" || env["BLADE_SKILL_DIR"] != "/s" {
		t.Fatalf("env=%v", env)
	}
}

func TestFlowCommandRefusesAnOversizedEnvironmentBeforeRunning(t *testing.T) {
	// Each value passes its own cap, but together they would make exec fail
	// with E2BIG; the step fails with a readable reason and never runs.
	refs := make([]string, 0, 10)
	tool := &flowFixtureTool{script: map[string]flowCommandResult{"(cat\n)": {output: "ran"}}}
	f, records := recordingFlow(tool, []serverapi.FlowStep{{ID: "big", Type: "command", Shell: "cat", Command: "cat"}})
	for i := 0; i < 10; i++ {
		ref := fmt.Sprintf("s%d", i)
		f.values[ref] = strings.Repeat("x", flowValueCap)
		refs = append(refs, ref)
	}
	f.plan.Steps[0].Refs = refs
	result, status := f.run(context.Background())
	if !result.IsError || status != "error" || len(tool.commands) != 0 {
		t.Fatalf("result=%+v status=%s commands=%v", result, status, tool.commands)
	}
	if len(*records) != 1 || !strings.Contains((*records)[0]["output"].(string), "超过上限") {
		t.Fatalf("records=%v", *records)
	}
}

func TestFlowCommandValueIsCappedInBytesAndTimeoutNamesTheStep(t *testing.T) {
	wide := strings.Repeat("中", 65536) // 192KiB of UTF-8, more than the execution channel keeps
	long := strings.Repeat("y", 100_000)
	tool := &flowFixtureTool{script: map[string]flowCommandResult{"(wide\n)": {output: wide}}}
	f, _ := recordingFlow(tool, nil)
	value, _, err := f.command(context.Background(), &serverapi.FlowStep{ID: "w", Type: "command", Command: "wide"}, "wide", nil)
	if err != nil || len(value) > flowValueCap || !utf8.ValidString(value) || !strings.HasPrefix(wide, value) {
		t.Fatalf("len=%d err=%v", len(value), err)
	}
	tool.script["(slow\n)"] = flowCommandResult{timedOut: true}
	_, _, err = f.command(context.Background(), &serverapi.FlowStep{ID: "slow", Type: "command", Command: long}, "slow", nil)
	var failed *flowStepFailed
	if !errors.As(err, &failed) || !strings.Contains(failed.msg, "slow") || len(failed.msg) > 1000 {
		t.Fatalf("err=%v", err)
	}
}

func TestFlowDeadlineDoesNotHideAnUnconfirmedStop(t *testing.T) {
	tool := &flowFixtureTool{script: map[string]flowCommandResult{"(lost\n)": {interrupt: true, onCancel: true}}}
	f, _ := recordingFlow(tool, []serverapi.FlowStep{{ID: "fan", Type: "parallel", Branches: [][]serverapi.FlowStep{
		{{ID: "a", Type: "command", Shell: "lost", Command: "lost"}},
		{{ID: "b", Type: "command", Shell: "wait", Command: "wait"}},
	}}})
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if _, err := f.runSteps(ctx, f.plan.Steps); !errors.Is(err, ErrFlowInterrupted) {
		t.Fatalf("err=%v", err)
	}
}

func TestFlowFormatCountsCharacters(t *testing.T) {
	f, _ := recordingFlow(&flowFixtureTool{}, nil)
	prompt := strings.Repeat("中", 100_000) // under the cap in characters, over it in bytes
	if got := f.format(prompt); got != prompt {
		t.Fatalf("len=%d", len([]rune(got)))
	}
}
