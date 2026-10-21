package loop

import (
	"context"
	"encoding/csv"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type unavailableControlServer struct {
	childServer
	calls *int
}

func (s unavailableControlServer) PrepareRun(context.Context, serverapi.Lookup) (serverapi.PreparedRun, error) {
	*s.calls++
	return serverapi.PreparedRun{}, errors.New("model or sandbox unavailable")
}
func (s unavailableControlServer) ModelChoice(context.Context, serverapi.Lookup) (string, error) {
	*s.calls++
	return "", errors.New("model unavailable")
}
func (s unavailableControlServer) ResolveModel(context.Context, serverapi.Lookup) (serverapi.ModelConfig, error) {
	*s.calls++
	return serverapi.ModelConfig{}, errors.New("model unavailable")
}
func (s unavailableControlServer) GetExecutionBinding(context.Context, serverapi.Lookup) (serverapi.ExecutionBinding, error) {
	*s.calls++
	return serverapi.ExecutionBinding{}, errors.New("sandbox unavailable")
}

func TestRecoveryControlCrashPrefixesNeedNoExecutionDependencies(t *testing.T) {
	raw, err := os.ReadFile("../verification/control-recovery-cases.csv")
	if err != nil {
		t.Fatal(err)
	}
	rows, err := csv.NewReader(strings.NewReader(string(raw))).ReadAll()
	if err != nil || len(rows) == 0 {
		t.Fatalf("invalid model cases: %v", err)
	}
	for _, row := range rows {
		for _, tail := range []string{"complete", "partial_utf8"} {
			t.Run(strings.Join(row, "/")+"/"+tail, func(t *testing.T) {
				engine, queue, workspace, _ := childRunFixture(t, false)
				ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				defer cancel()
				request := runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "control-crash", Kind: "start"}
				owned, err := queue.StartClaim(ctx, workspace, "lost-control", 2, claimChildRun(t, queue, request), engine.Server.(childServer).spec.Raw)
				if err != nil || owned == nil {
					t.Fatalf("start: %v", err)
				}
				pause := map[string]any{"tool_call_id": "question", "questions": []any{map[string]any{"question": "Proceed?"}}}
				if strings.Contains(row[0], "wait") {
					if strings.HasSuffix(row[0], "child") {
						parent, err := appendLoopMessage(ctx, owned, "root", "user-1", map[string]any{"role": "assistant", "tool_calls": []llm.ToolCall{orderedToolCall("fork", "Agent", "{}")}})
						if err != nil {
							t.Fatal(err)
						}
						spec, _ := json.Marshal(childSpec{SessionID: "s1", UserID: "alice", ParentCallID: "fork", ParentTip: parent.ID, ChildRunID: "child", MaxTurns: 5})
						start, _ := sessions.LoopEntry("loop_started", sessions.LoopBoundary{RunID: request.RunID, LoopName: "agent:control", ParentLoopName: "root", Spec: spec})
						if _, err := owned.Append(ctx, start); err != nil {
							t.Fatal(err)
						}
						data, _ := json.Marshal(map[string]any{"child_loop_name": "agent:control", "child_pause_tool_call_id": "question", "parent_fork_tool_call_id": "fork", "pause_tool_data": pause})
						_, err = owned.Append(ctx, sessions.Entry{Kind: "child_pause", LoopName: "agent:control", Extra: map[string]json.RawMessage{"parent_tip": quotedJSON(parent.ID), "data": data}})
						if err != nil {
							t.Fatal(err)
						}
					} else {
						question, err := appendLoopMessage(ctx, owned, "root", "user-1", map[string]any{"role": "assistant", "tool_calls": []llm.ToolCall{orderedToolCall("question", "AskUserQuestion", "{}")}})
						if err != nil {
							t.Fatal(err)
						}
						_, err = appendLoopMessage(ctx, owned, "root", question.ID, map[string]any{"role": "tool", "tool_call_id": "question", "_pause_tool_data": pause})
						if err != nil {
							t.Fatal(err)
						}
					}
				}
				stopping := strings.HasPrefix(row[0], "stop")
				if stopping {
					if _, err := queue.SendCommand(ctx, "s1", runner.Command{ID: "stop", Kind: "StopRun", Payload: quotedRun(request.RunID)}); err != nil {
						t.Fatal(err)
					}
					if row[1] != "queued" {
						_, err = owned.Append(ctx, sessions.Entry{Kind: "run_command", ID: "stop-stop", LoopName: "root", Extra: map[string]json.RawMessage{"run_id": quotedJSON(request.RunID), "command_id": quotedJSON("stop")}})
						if err != nil {
							t.Fatal(err)
						}
						if row[1] != "recorded" {
							commands, err := queue.ReadCommandsAfter(ctx, "s1", "0")
							if err != nil || len(commands) != 1 {
								t.Fatalf("commands: %v %v", commands, err)
							}
							if err := queue.AckCommand(ctx, "s1", commands[0].ID); err != nil {
								t.Fatal(err)
							}
						}
					}
				}
				if row[1] == "ended" {
					outcome := pausedOutcome(pause)
					if stopping {
						outcome = sessions.RunOutcome{Status: "interrupted", FinishReason: "user_stop"}
					}
					if err := owned.AppendEnd(ctx, outcome); err != nil {
						t.Fatal(err)
					}
				}
				// Release ownership without any additional history (the persisted crash prefix).
				if err := owned.Close(ctx); err != nil {
					t.Fatal(err)
				}
				history, err := sessions.ReadRootHistoryAt(workspace, "s1")
				if err != nil {
					t.Fatal(err)
				}
				recovery := request
				recovery.Kind = "recover"
				for _, entry := range history.Entries {
					recovery.HandoffLogSeq = max(recovery.HandoffLogSeq, entry.LogSeq)
				}
				if tail == "partial_utf8" {
					root, err := runner.HistoryRoot(workspace, "s1")
					if err != nil {
						t.Fatal(err)
					}
					f, err := os.OpenFile(filepath.Join(root, "session.jsonl"), os.O_APPEND|os.O_WRONLY, 0600)
					if err != nil {
						t.Fatal(err)
					}
					_, writeErr := f.Write(append([]byte(`{"kind":"message","message":{"content":"`), 0xe4, 0xb8))
					if err := errors.Join(writeErr, f.Close()); err != nil {
						t.Fatal(err)
					}
				}
				// Unrelated input must remain untouched without the execution attachment resolver.
				if _, err := queue.SendCommand(ctx, "s1", runner.Command{ID: "supplement", Kind: "AppendInput", Payload: json.RawMessage(`{"run_id":"control-crash","message":"keep this input"}`)}); err != nil {
					t.Fatal(err)
				}
				calls := 0
				engine.Server = unavailableControlServer{childServer: engine.Server.(childServer), calls: &calls}
				engine.Model = steerTestModel(func(context.Context, llm.Request, func(llm.DeltaEvent)) (llm.Message, error) {
					calls++
					return llm.Message{}, errors.New("provider unavailable")
				})
				engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
					calls++
					return nil, errors.New("sandbox unavailable")
				}
				for range 2 {
					if err := engine.Run(ctx, claimChildRun(t, queue, recovery)); err != nil {
						t.Fatal(err)
					}
				}
				if calls != 0 {
					t.Fatalf("control recovery used execution dependencies %d times", calls)
				}
				history, err = sessions.ReadRootHistoryAt(workspace, "s1")
				if err != nil {
					t.Fatal(err)
				}
				ends, stops := 0, 0
				want := "waiting_for_input"
				if stopping {
					want = "interrupted"
				}
				for _, entry := range history.Entries {
					if entry.Kind == "run_command" {
						stops++
					}
					if entry.Kind == "run_end" {
						ends++
						if got := sessions.BusinessRunStatus(entry); got != want {
							t.Fatalf("status=%s want=%s", got, want)
						}
					}
				}
				if ends != 1 || (stopping && stops != 1) {
					t.Fatalf("end=%d stop=%d", ends, stops)
				}
				if !stopping && len(sessions.PendingQuestions(history)) != 1 {
					t.Fatal("question no longer answerable")
				}
				pending, err := queue.ReadCommandsAfter(ctx, "s1", "0")
				if err != nil || len(pending) != 1 || pending[0].Command.ID != "supplement" {
					t.Fatalf("unrelated input consumed: %v %v", pending, err)
				}
				writer, err := sessions.OpenWriter(workspace, "s1", nil)
				if err != nil {
					t.Fatalf("history lock retained: %v", err)
				}
				writer.Close()
			})
		}
	}
}

func quotedJSON(value string) json.RawMessage { raw, _ := json.Marshal(value); return raw }
func quotedRun(id string) json.RawMessage {
	raw, _ := json.Marshal(map[string]string{"run_id": id})
	return raw
}

func TestRecoveryControlPreservesExecutionAndAdmissionChecks(t *testing.T) {
	for _, scenario := range []string{"continue", "foreign_user", "stale_sequence", "reclaimed_start"} {
		t.Run(scenario, func(t *testing.T) {
			engine, queue, workspace, _ := childRunFixture(t, false)
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			request := runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "guarded", Kind: "start"}
			owned, err := queue.StartClaim(ctx, workspace, "lost", 2, claimChildRun(t, queue, request), engine.Server.(childServer).spec.Raw)
			if err != nil {
				t.Fatal(err)
			}
			if scenario != "continue" {
				_, err = owned.Append(ctx, sessions.Entry{Kind: "run_command", Extra: map[string]json.RawMessage{"run_id": quotedJSON(request.RunID)}})
				if err != nil {
					t.Fatal(err)
				}
			}
			if err := owned.Close(ctx); err != nil {
				t.Fatal(err)
			}
			history, err := sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			recovery, err := runner.RecoveryRequest(history)
			if err != nil {
				t.Fatal(err)
			}
			if scenario == "foreign_user" {
				recovery.UserID = "mallory"
			}
			if scenario == "stale_sequence" {
				recovery.HandoffLogSeq--
			}
			calls := 0
			engine.Server = unavailableControlServer{childServer: engine.Server.(childServer), calls: &calls}
			claim := claimChildRun(t, queue, recovery)
			if scenario == "reclaimed_start" {
				claim.Request, claim.Reclaimed = request, true
			}
			err = engine.Run(ctx, claim)
			if scenario == "continue" || scenario == "foreign_user" {
				if err == nil || calls == 0 {
					t.Fatalf("execution checks bypassed: err=%v calls=%d", err, calls)
				}
			} else if err != nil || calls != 0 {
				t.Fatalf("control path: err=%v calls=%d", err, calls)
			}
			history, err = sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			ends := 0
			for _, entry := range history.Entries {
				if entry.Kind == "run_end" {
					ends++
				}
			}
			want := 0
			if scenario == "reclaimed_start" {
				want = 1
			}
			if ends != want {
				t.Fatalf("end=%d want=%d", ends, want)
			}
		})
	}
}
