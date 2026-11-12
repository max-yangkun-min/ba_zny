package loop

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type steerTestModel func(context.Context, llm.Request, func(llm.DeltaEvent)) (llm.Message, error)

func (f steerTestModel) Complete(ctx context.Context, req llm.Request, delta func(llm.DeltaEvent)) (llm.Message, error) {
	return f(ctx, req, delta)
}

type steerTestTool struct {
	entered, release chan struct{}
	nextRelease      chan struct{}
	calls            atomic.Int32
	checkIdentity    func(context.Context, string)
}

func (s *steerTestTool) Close() error { return nil }
func (s *steerTestTool) Call(ctx context.Context, _, _, callID string, _ map[string]any) ToolResult {
	if s.checkIdentity != nil {
		defer s.checkIdentity(ctx, callID)
	}
	release := s.release
	if s.calls.Add(1) == 1 {
		close(s.entered)
	} else if s.nextRelease != nil {
		release = s.nextRelease
	}
	select {
	case <-release:
		return ToolResult{Output: "late-real-result"}
	case <-ctx.Done():
		return ToolResult{Output: "stopped", IsError: true}
	}
}

func TestSteerGraceUsesFirstArrivalAndPrefersReadyResult(t *testing.T) {
	r := &runState{steers: make(chan steerNotice, 2)}
	first := time.Now().Add(-3 * time.Second)
	r.acceptSteer(steerNotice{id: "one", at: first})
	r.acceptSteer(steerNotice{id: "two", at: time.Now()})
	if !r.steerDeadline.Equal(first.Add(2 * time.Second)) {
		t.Fatal("later input extended deadline")
	}
	task := &scheduledTool{done: make(chan toolOutcome, 1)}
	if _, completed := r.awaitTool(task); completed {
		t.Fatal("unfinished task should yield at deadline")
	}
	task.done <- toolOutcome{result: ToolResult{Output: "ready"}}
	if out, completed := r.awaitTool(task); !completed || out.result.Output != "ready" {
		t.Fatal("ready result lost to deadline")
	}
}

func TestSteerYieldsAnyToolAndDeliversLateResult(t *testing.T) {
	for _, name := range []string{"builtin:Bash", "builtin:Edit", "lazy:run", "fork:Agent", "batch"} {
		t.Run(name, func(t *testing.T) {
			engine, queue, workspace, _ := childRunFixture(t, false)
			service := engine.Server.(childServer)
			runtimeName := name
			if name == "batch" {
				runtimeName = "builtin:Bash"
			}
			service.spec.ToolNames = map[string]string{"Work": runtimeName}
			service.spec.ClientRequestID = "original-request"
			engine.Server = service
			tool := &steerTestTool{entered: make(chan struct{}), release: make(chan struct{})}
			tool.checkIdentity = func(ctx context.Context, callID string) {
				want := "original-request"
				if callID == "new-tool" {
					want = "request-steer"
				}
				if got := llm.CallIdentityFromContext(ctx).RequestID; got != want {
					t.Errorf("old tool identity changed: %s", got)
				}
			}
			if name == "batch" {
				tool.nextRelease = make(chan struct{})
			}
			engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
				return tool, nil
			}
			requests := make(chan llm.Request, 16)
			var calls, childCalls atomic.Int32
			engine.Model = steerTestModel(func(ctx context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
				if name == "fork:Agent" {
					system, _ := req.Messages[0].(map[string]any)
					if strings.Contains(fmt.Sprint(system["content"]), "child prompt") {
						childCalls.Add(1)
						close(tool.entered)
						select {
						case <-tool.release:
							return llm.Message{Role: "assistant", Content: "late-real-result"}, nil
						case <-ctx.Done():
							return llm.Message{}, ctx.Err()
						}
					}
				}
				requests <- req
				n := calls.Add(1)
				wantIdentity := "request-steer"
				if n == 1 {
					wantIdentity = "original-request"
				}
				if got := llm.CallIdentityFromContext(ctx).RequestID; got != wantIdentity {
					t.Errorf("model input identity=%s want=%s", got, wantIdentity)
				}
				if n == 1 {
					call := llm.ToolCall{ID: "held", Type: "function"}
					call.Function.Name = "Work"
					call.Function.Arguments = `{"description":"research","prompt":"slow task"}`
					toolCalls := []llm.ToolCall{call}
					if name == "batch" {
						next := call
						next.ID = "held-next"
						toolCalls = append(toolCalls, next)
					}
					return llm.Message{Role: "assistant", ToolCalls: toolCalls}, nil
				}
				if n == 2 && name == "builtin:Bash" {
					return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{orderedToolCall("new-tool", "Work", "{}")}}, nil
				}
				return llm.Message{Role: "assistant", Content: "continue"}, nil
			})
			ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
			defer cancel()
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "steering", Kind: "start"})
			done := make(chan error, 1)
			go func() { done <- engine.Run(ctx, claim) }()
			<-requests
			select {
			case <-tool.entered:
			case <-ctx.Done():
				t.Fatal("tool not started")
			}
			payload := json.RawMessage(`{"run_id":"steering","client_request_id":"request-steer","message":"new-direction","context_attachments":[{"id":"report","label":"报告","content":"steer-report-facts","update_format":"diff"}]}`)
			if _, err := queue.SendCommand(ctx, "s1", runner.Command{ID: "steer", Kind: "AppendInput", Payload: payload}); err != nil {
				t.Fatal(err)
			}
			var followup llm.Request
			select {
			case followup = <-requests:
			case <-ctx.Done():
				t.Fatal("tool blocked steering")
			}
			wire, _ := json.Marshal(followup.Messages)
			if !strings.Contains(string(wire), "new-direction") || !strings.Contains(string(wire), "steer-report-facts") || strings.Contains(string(wire), "late-real-result") {
				t.Fatalf("wrong early continuation: %s", wire)
			}
			if name == "batch" && tool.calls.Load() != 1 {
				t.Fatal("remaining batch ran before the first call completed")
			}
			close(tool.release)
			found := false
			for !found {
				select {
				case req := <-requests:
					wire, _ = json.Marshal(req.Messages)
					found = strings.Contains(string(wire), "late-real-result")
				case <-ctx.Done():
					t.Fatal("late result not delivered")
				}
			}
			if name == "batch" {
				close(tool.nextRelease)
			}
			select {
			case err := <-done:
				if err != nil {
					t.Fatal(err)
				}
			case <-ctx.Done():
				t.Fatal("run did not finish")
			}
			if name == "fork:Agent" && childCalls.Load() != 1 {
				t.Fatalf("child requests=%d", childCalls.Load())
			}
			expectedCalls := int32(1)
			if name == "batch" || name == "builtin:Bash" {
				expectedCalls = 2
			}
			if name != "fork:Agent" && tool.calls.Load() != expectedCalls {
				t.Fatalf("tool executed %d times", tool.calls.Load())
			}
			history, err := sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			for _, entry := range history.Entries {
				if strings.Contains(string(entry.Message), `"tool_calls"`) && entry.LoopName == "root" {
					var requestID string
					_ = json.Unmarshal(entry.Extra["input_request_id"], &requestID)
					want := "original-request"
					if strings.Contains(string(entry.Message), "new-tool") {
						want = "request-steer"
					}
					if requestID != want {
						t.Errorf("durable call identity=%s", requestID)
					}
				}
			}
			entries := make([]map[string]any, 0, len(history.Entries))
			for _, entry := range history.Entries {
				raw, _ := json.Marshal(entry)
				var m map[string]any
				_ = json.Unmarshal(raw, &m)
				entries = append(entries, m)
			}
			reducer := projections.NewHistoryReducer(projections.NewProjectionBuilder(nil, nil))
			if err := reducer.Append(entries, nil); err != nil {
				t.Fatal(err)
			}
			matches := 0
			for _, turn := range reducer.Turns() {
				for _, call := range turn.ToolCalls {
					if call.ID == "held" {
						matches++
						if call.Status != projections.ToolDone || call.Result != "late-real-result" {
							t.Fatalf("late history result=%+v", call)
						}
					}
				}
			}
			if matches != 1 {
				t.Fatalf("tool ownership count=%d", matches)
			}
		})
	}
}

func TestSteerDropsUnfinishedGeneration(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	entered := make(chan struct{})
	var calls atomic.Int32
	requests := make(chan llm.Request, 2)
	engine.Model = steerTestModel(func(ctx context.Context, req llm.Request, delta func(llm.DeltaEvent)) (llm.Message, error) {
		requests <- req
		if calls.Add(1) == 1 {
			delta(llm.DeltaEvent{Type: "llm:tool_call:arguments:delta", ID: "partial", ArgumentsDelta: "UNFINISHED-EDIT"})
			close(entered)
			<-ctx.Done()
			call := llm.ToolCall{ID: "partial"}
			call.Function.Name = "Edit"
			call.Function.Arguments = "UNFINISHED-EDIT"
			return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}}, ctx.Err()
		}
		return llm.Message{Role: "assistant", Content: "new answer"}, nil
	})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "generation", Kind: "start"})
	done := make(chan error, 1)
	go func() { done <- engine.Run(ctx, claim) }()
	<-requests
	select {
	case <-entered:
	case <-ctx.Done():
		t.Fatal("model not started")
	}
	_, err := queue.SendCommand(ctx, "s1", runner.Command{ID: "steer", Kind: "AppendInput", Payload: json.RawMessage(`{"run_id":"generation","message":"new-direction"}`)})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case req := <-requests:
		raw, _ := json.Marshal(req.Messages)
		if strings.Contains(string(raw), "UNFINISHED") || !strings.Contains(string(raw), "new-direction") {
			t.Fatalf("wrong continuation %s", raw)
		}
	case <-ctx.Done():
		t.Fatal("generation not preempted")
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-ctx.Done():
		t.Fatal("run did not finish")
	}
	history, _ := sessions.ReadRootHistoryAt(workspace, "s1")
	raw, _ := json.Marshal(history)
	if strings.Contains(string(raw), "UNFINISHED") || strings.Contains(string(raw), `"tool_call_id":"partial"`) {
		t.Fatal("unfinished call retained in history")
	}
	keys, _ := queue.Client.Keys(ctx, "*").Result()
	for _, key := range keys {
		kind, _ := queue.Client.Type(ctx, key).Result()
		if kind != "stream" {
			continue
		}
		rows, _ := queue.Client.XRange(ctx, key, "-", "+").Result()
		raw, _ := json.Marshal(rows)
		if strings.Contains(string(raw), "UNFINISHED") {
			t.Fatalf("unfinished arguments published in %s", key)
		}
	}
}

func TestStopSettlesToolAfterSteering(t *testing.T) {
	testSteeredToolEnd(t, false, false)
}

func TestSteerEndSettlesEveryTool(t *testing.T) {
	for _, mode := range []struct{ batch, modelError bool }{{batch: true}, {modelError: true}, {batch: true, modelError: true}} {
		t.Run(fmt.Sprint("batch=", mode.batch, "/modelError=", mode.modelError), func(t *testing.T) {
			testSteeredToolEnd(t, mode.batch, mode.modelError)
		})
	}
}

func testSteeredToolEnd(t *testing.T, batch, modelError bool) {
	t.Helper()
	engine, queue, workspace, _ := childRunFixture(t, false)
	service := engine.Server.(childServer)
	service.spec.ToolNames = map[string]string{"Work": "lazy:run"}
	engine.Server = service
	tool := &steerTestTool{entered: make(chan struct{}), release: make(chan struct{})}
	engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return tool, nil
	}
	var calls atomic.Int32
	sampling := make(chan struct{})
	engine.Model = steerTestModel(func(ctx context.Context, _ llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
		if calls.Add(1) == 1 {
			call := llm.ToolCall{ID: "held", Type: "function"}
			call.Function.Name = "Work"
			call.Function.Arguments = "{}"
			calls := []llm.ToolCall{call}
			if batch {
				calls = append(calls, orderedToolCall("next", "Work", "{}"), orderedToolCall("third", "Work", "{}"))
			}
			return llm.Message{Role: "assistant", ToolCalls: calls}, nil
		}
		close(sampling)
		if modelError {
			return llm.Message{}, fmt.Errorf("model request failed")
		}
		<-ctx.Done()
		return llm.Message{}, ctx.Err()
	})
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "stop-steered", Kind: "start"})
	done := make(chan error, 1)
	go func() { done <- engine.Run(ctx, claim) }()
	select {
	case <-tool.entered:
	case <-ctx.Done():
		t.Fatal("tool not started")
	}
	_, err := queue.SendCommand(ctx, "s1", runner.Command{ID: "steer", Kind: "AppendInput", Payload: json.RawMessage(`{"run_id":"stop-steered","message":"new-direction"}`)})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-sampling:
	case <-ctx.Done():
		t.Fatal("tool did not yield")
	}
	if !modelError {
		_, err = queue.SendCommand(ctx, "s1", runner.Command{ID: "stop", Kind: "StopRun", Payload: json.RawMessage(`{"run_id":"stop-steered"}`)})
		if err != nil {
			t.Fatal(err)
		}
	}
	select {
	case err := <-done:
		if (err != nil) != modelError {
			t.Fatalf("modelError=%v run error=%v", modelError, err)
		}
	case <-ctx.Done():
		t.Fatal("stop did not finish")
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	last := ""
	settled := map[string]bool{}
	for _, entry := range history.Entries {
		var m map[string]any
		if json.Unmarshal(entry.Message, &m) == nil && m["role"] == "tool" {
			settled[fmt.Sprint(m["tool_call_id"])] = m["_tool_pending"] != true
			if m["tool_call_id"] == "held" {
				last = fmt.Sprint(m["content"])
			}
		}
	}
	want := 1
	if batch {
		want = 3
	}
	if len(settled) != want || tool.calls.Load() != 1 {
		t.Fatalf("settled=%v calls=%d", settled, tool.calls.Load())
	}
	for id, done := range settled {
		if !done {
			t.Errorf("tool %s still pending", id)
		}
	}
	if last != "已停止" {
		t.Fatalf("deferred result left unfinished: %s", last)
	}
}

type steerBoundaryTool struct {
	*steerTestTool
	firstResult    ToolResult
	controlResult  ToolResult
	applied        atomic.Bool
	stale          atomic.Bool
	dependentCalls atomic.Int32
	controlDone    chan struct{}
}

func (s *steerBoundaryTool) Call(ctx context.Context, loop, name, callID string, args map[string]any) ToolResult {
	if name == "control:finish" {
		close(s.controlDone)
		return s.controlResult
	}
	if name == "dependent" {
		s.dependentCalls.Add(1)
		s.stale.Store(!s.applied.Load())
		return ToolResult{Output: "dependent-result"}
	}
	result := s.steerTestTool.Call(ctx, loop, name, callID, args)
	if result.IsError || s.firstResult.Output == "" {
		return result
	}
	return s.firstResult
}
func (s *steerBoundaryTool) ApplyCommitted(ToolResult) { s.applied.Store(true) }

type steerCommitServer struct {
	childServer
	entered, release chan struct{}
	fail             bool
}

func (s *steerCommitServer) CommitWorkspaceChange(ctx context.Context, _ serverapi.Lookup, _ string) error {
	close(s.entered)
	select {
	case <-s.release:
	case <-ctx.Done():
		return ctx.Err()
	}
	if s.fail {
		return fmt.Errorf("confirmation failed")
	}
	return nil
}

func TestSteerDependentWaitsForWorkspaceConfirmation(t *testing.T) {
	for _, fail := range []bool{false, true} {
		t.Run(fmt.Sprint("failure=", fail), func(t *testing.T) {
			engine, queue, workspace, _ := childRunFixture(t, false)
			server := &steerCommitServer{childServer: engine.Server.(childServer), entered: make(chan struct{}), release: make(chan struct{}), fail: fail}
			server.spec.ToolNames = map[string]string{"Work": "workspace:CD", "Next": "dependent"}
			engine.Server = server
			tool := &steerBoundaryTool{steerTestTool: &steerTestTool{entered: make(chan struct{}), release: make(chan struct{})}, firstResult: ToolResult{Output: "confirmed-workspace", AppendRecords: []sessions.Entry{{Kind: "workspace_change", Extra: map[string]json.RawMessage{"data": json.RawMessage(`{"to":"/new"}`)}}}}}
			engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
				return tool, nil
			}
			var calls atomic.Int32
			followup := make(chan struct{})
			engine.Model = steerTestModel(func(context.Context, llm.Request, func(llm.DeltaEvent)) (llm.Message, error) {
				if calls.Add(1) == 1 {
					return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{orderedToolCall("held", "Work", "{}"), orderedToolCall("next", "Next", "{}")}}, nil
				}
				if calls.Load() == 2 {
					close(followup)
				}
				return llm.Message{Role: "assistant", Content: "continue"}, nil
			})
			ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
			defer cancel()
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "commit-steer", Kind: "start"})
			done := make(chan error, 1)
			go func() { done <- engine.Run(ctx, claim) }()
			awaitTestSignal(t, ctx, tool.entered)
			_, err := queue.SendCommand(ctx, "s1", runner.Command{ID: "steer", Kind: "AppendInput", Payload: json.RawMessage(`{"run_id":"commit-steer","message":"new-direction"}`)})
			if err != nil {
				t.Fatal(err)
			}
			awaitTestSignal(t, ctx, followup)
			close(tool.release)
			awaitTestSignal(t, ctx, server.entered)
			if tool.dependentCalls.Load() != 0 {
				t.Fatal("dependent executed before confirmation")
			}
			close(server.release)
			select {
			case err := <-done:
				if err != nil {
					t.Fatal(err)
				}
			case <-ctx.Done():
				t.Fatal("run stuck")
			}
			if tool.stale.Load() {
				t.Fatal("dependent observed old workspace")
			}
			want := int32(1)
			if fail {
				want = 0
			}
			if tool.dependentCalls.Load() != want {
				t.Fatalf("dependent calls=%d want=%d", tool.dependentCalls.Load(), want)
			}
			history, _ := sessions.ReadRootHistoryAt(workspace, "s1")
			raw, _ := json.Marshal(history)
			if fail && !strings.Contains(string(raw), "workspace_commit_failed") {
				t.Fatal("missing commit failure")
			}
		})
	}
}

func awaitTestSignal(t *testing.T, ctx context.Context, ch <-chan struct{}) {
	t.Helper()
	select {
	case <-ch:
	case <-ctx.Done():
		t.Fatal("signal not received")
	}
}

func TestSteerSettlesToolsBeforeTerminalOrPause(t *testing.T) {
	for _, mode := range []struct{ pause, steerAgain bool }{{}, {pause: true}, {steerAgain: true}, {pause: true, steerAgain: true}} {
		pause := mode.pause
		t.Run(fmt.Sprint("pause=", pause, "/steerAgain=", mode.steerAgain), func(t *testing.T) {
			engine, queue, workspace, _ := childRunFixture(t, false)
			server := engine.Server.(childServer)
			server.spec.ToolNames = map[string]string{"Work": "lazy:run", "Finish": "control:finish"}
			engine.Server = server
			control := ToolResult{Output: "control-result", Terminal: map[string]any{"result": "done"}}
			if pause {
				control.Terminal = nil
				control.Pause = map[string]any{"question": "next?"}
			}
			tool := &steerBoundaryTool{steerTestTool: &steerTestTool{entered: make(chan struct{}), release: make(chan struct{})}, controlResult: control, controlDone: make(chan struct{})}
			engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
				return tool, nil
			}
			var calls atomic.Int32
			resumed := make(chan struct{})
			engine.Model = steerTestModel(func(context.Context, llm.Request, func(llm.DeltaEvent)) (llm.Message, error) {
				n := calls.Add(1)
				if n == 1 {
					return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{orderedToolCall("held", "Work", "{}")}}, nil
				}
				if n == 2 {
					return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{orderedToolCall("finish", "Finish", "{}")}}, nil
				}
				if n == 3 {
					close(resumed)
				}
				return llm.Message{Role: "assistant", Content: "new direction accepted"}, nil
			})
			ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
			defer cancel()
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "finish-steer", Kind: "start"})
			done := make(chan error, 1)
			go func() { done <- engine.Run(ctx, claim) }()
			awaitTestSignal(t, ctx, tool.entered)
			_, err := queue.SendCommand(ctx, "s1", runner.Command{ID: "steer", Kind: "AppendInput", Payload: json.RawMessage(`{"run_id":"finish-steer","message":"new-direction"}`)})
			if err != nil {
				t.Fatal(err)
			}
			awaitTestSignal(t, ctx, tool.controlDone)
			select {
			case err := <-done:
				t.Fatalf("run ended with outstanding tool: %v", err)
			case <-time.After(50 * time.Millisecond):
			}
			if mode.steerAgain {
				_, err := queue.SendCommand(ctx, "s1", runner.Command{ID: "steer-again", Kind: "AppendInput", Payload: json.RawMessage(`{"run_id":"finish-steer","message":"another-direction"}`)})
				if err != nil {
					t.Fatal(err)
				}
				awaitTestSignal(t, ctx, resumed)
			}
			close(tool.release)
			select {
			case err := <-done:
				if err != nil {
					t.Fatal(err)
				}
			case <-ctx.Done():
				t.Fatal("run stuck")
			}
			history, err := sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			last := ""
			resultIndex, endIndex := -1, -1
			for i, entry := range history.Entries {
				var m map[string]any
				if json.Unmarshal(entry.Message, &m) == nil && m["role"] == "tool" && m["tool_call_id"] == "held" {
					last = fmt.Sprint(m["content"])
					resultIndex = i
				}
				if entry.Kind == "run_end" {
					endIndex = i
				}
			}
			if last != "late-real-result" || endIndex <= resultIndex {
				t.Fatalf("late result=%q resultIndex=%d endIndex=%d", last, resultIndex, endIndex)
			}
		})
	}
}

func TestSteerBlockedChainStaysBlocked(t *testing.T) {
	for _, pause := range []bool{false, true} {
		t.Run(fmt.Sprint("pause=", pause), func(t *testing.T) {
			engine, queue, _, _ := childRunFixture(t, false)
			server := engine.Server.(childServer)
			server.spec.ToolNames = map[string]string{"Work": "lazy:run", "Next": "dependent"}
			engine.Server = server
			control := ToolResult{Output: "late-real-result", Terminal: map[string]any{"result": "done"}}
			if pause {
				control.Terminal = nil
				control.Pause = map[string]any{"question": "next?"}
			}
			tool := &steerBoundaryTool{steerTestTool: &steerTestTool{entered: make(chan struct{}), release: make(chan struct{})}, firstResult: control}
			engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
				return tool, nil
			}
			var calls atomic.Int32
			followup := make(chan struct{})
			engine.Model = steerTestModel(func(context.Context, llm.Request, func(llm.DeltaEvent)) (llm.Message, error) {
				if calls.Add(1) == 1 {
					return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{orderedToolCall("held", "Work", "{}"), orderedToolCall("next", "Next", "{}"), orderedToolCall("third", "Next", "{}")}}, nil
				}
				close(followup)
				return llm.Message{Role: "assistant", Content: "continue"}, nil
			})
			ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
			defer cancel()
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "chain-steer", Kind: "start"})
			done := make(chan error, 1)
			go func() { done <- engine.Run(ctx, claim) }()
			awaitTestSignal(t, ctx, tool.entered)
			_, err := queue.SendCommand(ctx, "s1", runner.Command{ID: "steer", Kind: "AppendInput", Payload: json.RawMessage(`{"run_id":"chain-steer","message":"new-direction"}`)})
			if err != nil {
				t.Fatal(err)
			}
			awaitTestSignal(t, ctx, followup)
			close(tool.release)
			select {
			case err := <-done:
				if err != nil {
					t.Fatal(err)
				}
			case <-ctx.Done():
				t.Fatal("run stuck")
			}
			if tool.dependentCalls.Load() != 0 {
				t.Fatalf("blocked chain executed %d calls", tool.dependentCalls.Load())
			}
		})
	}
}

func TestSteerToolTimingStartsAtLaunch(t *testing.T) {
	previous := &scheduledTool{}
	r := &runState{e: &Engine{}, workCtx: context.Background(), spec: serverapi.RunSpec{ToolNames: map[string]string{"Work": "builtin:Bash"}}, toolWake: make(chan struct{}, 1)}
	failure := ToolResult{Output: "not executed", IsError: true}
	task := r.startTool(orderedToolCall("next", "Work", "{}"), &failure, []*scheduledTool{previous})
	if !task.started.IsZero() {
		t.Fatal("queued tool already has execution timestamp")
	}
	previous.settled, previous.proceed = true, true
	before := time.Now()
	r.startReadyTools()
	<-task.done
	if task.started.Before(before) {
		t.Fatal("execution timestamp includes dependency wait")
	}
}

func TestSteerFastResultDeliversInputBeforeControlOrTurnLimit(t *testing.T) {
	for _, mode := range []string{"ordinary", "terminal", "pause"} {
		t.Run(mode, func(t *testing.T) {
			engine, queue, _, _ := childRunFixture(t, false)
			server := engine.Server.(childServer)
			server.spec.ToolNames = map[string]string{"Work": "lazy:run"}
			server.spec.MaxTurns = 1
			engine.Server = server
			result := ToolResult{Output: "fast-result"}
			if mode == "terminal" {
				result.Terminal = map[string]any{"result": "done"}
			}
			if mode == "pause" {
				result.Pause = map[string]any{"question": "next?"}
			}
			tool := &steerBoundaryTool{steerTestTool: &steerTestTool{entered: make(chan struct{}), release: make(chan struct{})}, firstResult: result}
			engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
				return tool, nil
			}
			var calls atomic.Int32
			followup := make(chan llm.Request, 1)
			allowFinish := make(chan struct{})
			engine.Model = steerTestModel(func(ctx context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
				if calls.Add(1) == 1 {
					return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{orderedToolCall("held", "Work", "{}")}}, nil
				}
				followup <- req
				select {
				case <-allowFinish:
				case <-ctx.Done():
					return llm.Message{}, ctx.Err()
				}
				return llm.Message{Role: "assistant", Content: "new direction accepted"}, nil
			})
			ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
			defer cancel()
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "fast-steer", Kind: "start"})
			done := make(chan error, 1)
			go func() { done <- engine.Run(ctx, claim) }()
			awaitTestSignal(t, ctx, tool.entered)
			_, err := queue.SendCommand(ctx, "s1", runner.Command{ID: "steer", Kind: "AppendInput", Payload: json.RawMessage(`{"run_id":"fast-steer","message":"new-direction"}`)})
			if err != nil {
				t.Fatal(err)
			}
			// Release immediately: exercise the ready-result path without waiting out the grace period.
			close(tool.release)
			select {
			case req := <-followup:
				wire, _ := json.Marshal(req.Messages)
				if !strings.Contains(string(wire), "new-direction") || !strings.Contains(string(wire), "fast-result") {
					t.Fatalf("input or ready result lost: %s", wire)
				}
			case err := <-done:
				t.Fatalf("run ended before delivering input: %v", err)
			case <-ctx.Done():
				t.Fatal("input not delivered")
			}
			close(allowFinish)
			select {
			case err := <-done:
				if err != nil {
					t.Fatal(err)
				}
			case <-ctx.Done():
				t.Fatal("run stuck")
			}
		})
	}
}

func TestSteerAttachmentsSurviveForcedCompaction(t *testing.T) {
	engine, queue, _, _ := childRunFixture(t, false)
	service := engine.Server.(childServer)
	service.spec.CompactionRatio = 0.75
	service.spec.Provider.ContextWindow = 128000
	engine.Server = service
	model := &overflowThenSummaryModel{}
	engine.Model = model
	ctx := context.Background()
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "steer-compact", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"start work"`)}})
	_, err := queue.SendCommand(ctx, "s1", runner.Command{ID: "report-input", Kind: "AppendInput", Payload: json.RawMessage(`{"run_id":"steer-compact","client_request_id":"report-request","message":"use latest report","context_attachments":[{"id":"report","label":"报告","content":"latest-steer-report","update_format":"diff"}]}`)})
	if err != nil {
		t.Fatal(err)
	}
	if err := engine.Run(ctx, claim); err != nil {
		t.Fatal(err)
	}
	retry, _ := json.Marshal(model.retry)
	if model.summaryCalls != 1 || model.chatCalls != 2 || !strings.Contains(string(retry), "latest-steer-report") {
		t.Fatalf("attachment lost after compaction: summaries=%d chats=%d retry=%s", model.summaryCalls, model.chatCalls, retry)
	}
}

func TestSteerContextRevocationSurvivesForcedCompaction(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	service := engine.Server.(childServer)
	service.spec.CompactionRatio = 0.75
	service.spec.Provider.ContextWindow = 128000
	service.atoms = serverapi.ApplicationAttachmentAtoms(json.RawMessage(`{"client_request_id":"original","context_attachments":[{"id":"board","label":"Board","content":"retired-board-content","update_format":"diff"}]}`))
	engine.Server = service
	model := &overflowThenSummaryModel{}
	engine.Model = model
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "remove-compact", Kind: "start", Input: &runner.ChatInput{ClientRequestID: "original", Message: json.RawMessage(`"start work"`)}})
	_, err := queue.SendCommand(ctx, "s1", runner.Command{ID: "remove-input", Kind: "AppendInput", Payload: json.RawMessage(`{"run_id":"remove-compact","client_request_id":"remove-request","message":"continue without board","context_attachments":[{"id":"board","label":"Board","content":"","action":"remove"}]}`)})
	if err != nil {
		t.Fatal(err)
	}
	if err = engine.Run(ctx, claim); err != nil {
		t.Fatal(err)
	}
	retry, _ := json.Marshal(model.retry)
	if model.summaryCalls != 1 || model.chatCalls != 2 || !strings.Contains(string(retry), `context_removed key=\"application-text/board\"`) {
		t.Fatalf("revocation lost: summaries=%d chats=%d retry=%s", model.summaryCalls, model.chatCalls, retry)
	}
	history, err := sessions.ReadHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	removed, published := 0, 0
	for _, entry := range history.Entries {
		if entry.Kind != "context" {
			continue
		}
		var source, data map[string]any
		json.Unmarshal(entry.Extra["source"], &source)
		json.Unmarshal(entry.Extra["data"], &data)
		if source["key"] == "board" {
			if data["action"] == "removed" {
				removed++
			} else {
				published++
			}
		}
	}
	if removed != 1 || published != 1 {
		t.Fatalf("removed=%d published=%d", removed, published)
	}
}
