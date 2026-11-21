package loop

import (
	"context"
	"encoding/json"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type stoppedBatchTool struct {
	entered, release chan struct{}
	calls            atomic.Int32
	commitCanceled   bool
	workContext      chan context.Context
}

func (*stoppedBatchTool) Close() error { return nil }

func (tool *stoppedBatchTool) Call(ctx context.Context, _, _, id string, _ map[string]any) ToolResult {
	tool.calls.Add(1)
	switch id {
	case "first":
		return ToolResult{Output: "real result"}
	case "second":
		if tool.commitCanceled {
			tool.workContext <- ctx
			return ToolResult{
				Output: "confirmed stop", Canceled: true, IsError: true,
				AppendRecords: []sessions.Entry{{Kind: "workspace_change", Extra: map[string]json.RawMessage{
					"data": json.RawMessage(`{"to":"/new"}`),
				}}},
			}
		}
		if tool.entered != nil {
			close(tool.entered)
			if tool.release == nil {
				<-ctx.Done()
				return ToolResult{Output: "confirmed stop", Canceled: true, IsError: true}
			}
			// Keep the outcome unavailable until the run ends to force awaitTool's stop branch.
			<-tool.release
		}
		return ToolResult{Interrupted: true, IsError: true}
	default:
		return ToolResult{Output: "unexpected execution"}
	}
}

func TestInterruptedToolBatchSettlesUnscheduledCalls(t *testing.T) {
	for _, branch := range []string{"awaitTool", "commitTool", "quickCancellation", "stopDuringCanceledCommit"} {
		t.Run(branch, func(t *testing.T) {
			engine, queue, workspace, _ := childRunFixture(t, false)
			server := engine.Server.(childServer)
			server.spec.ToolNames = map[string]string{"Bash": "builtin:Bash"}
			engine.Server = server
			ids := []string{"first", "second", "third", "fourth"}
			model := &orderedParentModel{}
			for _, id := range ids {
				model.calls = append(model.calls, orderedToolCall(id, "Bash", "{}"))
			}
			engine.Model = model
			tool := &stoppedBatchTool{}
			var committing *steerCommitServer
			switch branch {
			case "awaitTool", "quickCancellation":
				tool.entered = make(chan struct{})
			case "stopDuringCanceledCommit":
				tool.commitCanceled = true
				tool.workContext = make(chan context.Context, 1)
				committing = &steerCommitServer{childServer: server, entered: make(chan struct{}), release: make(chan struct{})}
				engine.Server = committing
			}
			if branch == "awaitTool" {
				tool.release = make(chan struct{})
				defer close(tool.release)
				engine.ToolStopGrace = 20 * time.Millisecond
			}
			engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
				return tool, nil
			}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "stopped-batch", Kind: "start"})
			done := make(chan error, 1)
			go func() { done <- engine.Run(ctx, claim) }()
			stopAfter := tool.entered
			if committing != nil {
				// Stop only after the owner has consumed the canceled result.
				stopAfter = committing.entered
			}
			if stopAfter != nil {
				awaitTestSignal(t, ctx, stopAfter)
				if _, err := queue.SendCommand(ctx, "s1", runner.Command{ID: "stop", Kind: "StopRun", Payload: json.RawMessage(`{"run_id":"stopped-batch"}`)}); err != nil {
					t.Fatal(err)
				}
			}
			if committing != nil {
				workCtx := <-tool.workContext
				awaitTestSignal(t, ctx, workCtx.Done())
				close(committing.release)
			}
			select {
			case err := <-done:
				if branch != "commitTool" && err != nil ||
					branch == "commitTool" && (err == nil || !strings.Contains(err.Error(), "tool execution state is unknown")) {
					t.Fatalf("unexpected run error: %v", err)
				}
			case <-ctx.Done():
				t.Fatal("run did not finish")
			}
			if count := tool.calls.Load(); count != 2 {
				t.Fatalf("executed %d tools, want 2", count)
			}

			history, err := sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			want := map[string]string{"first": "real result", "second": unknownToolOutcome, "third": "已停止，未执行", "fourth": "已停止，未执行"}
			if branch == "quickCancellation" || committing != nil {
				want["second"] = "confirmed stop"
			}
			seqs := map[string]uint64{}
			var interruptedEnd uint64
			for _, row := range history.Entries {
				if row.Kind == "run_end" && string(row.Extra["status"]) == `"interrupted"` {
					interruptedEnd = row.LogSeq
				}
				var message map[string]any
				if json.Unmarshal(row.Message, &message) != nil || message["role"] != "tool" {
					continue
				}
				id, _ := message["tool_call_id"].(string)
				if output, ok := want[id]; !ok || message["content"] != output || seqs[id] != 0 {
					t.Fatalf("unexpected tool result: %v", message)
				}
				seqs[id] = row.LogSeq
			}
			for _, id := range ids {
				if seqs[id] == 0 || seqs[id] >= interruptedEnd {
					t.Fatalf("tool %s log_seq=%d, interrupted run_end log_seq=%d", id, seqs[id], interruptedEnd)
				}
			}
			turns, err := projectRunnerHistory(t, history)
			if err != nil {
				t.Fatal(err)
			}
			projected := map[string]any{}
			for _, turn := range turns {
				for _, call := range turn.ToolCalls {
					if call.Status == projections.ToolPending {
						t.Fatalf("tool %s still pending", call.ID)
					}
					projected[call.ID] = call.Result
				}
			}
			for _, id := range ids {
				if projected[id] != want[id] {
					t.Fatalf("projected result for %s=%q, want %q", id, projected[id], want[id])
				}
			}
		})
	}
}
