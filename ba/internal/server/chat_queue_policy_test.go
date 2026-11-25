package server

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/socketiogateway"
)

func TestBatchRecoversClaimAndLostCommandACKBeforeStartingOwner(t *testing.T) {
	for _, window := range []string{"after-binding", "lost-command-ack", "economic-busy-before-start"} {
		t.Run(window, func(t *testing.T) {
			d, writes := dispatchFixture(t)
			ctx := context.Background()
			writer, err := sessions.OpenWriter(writes.Workspace, "s1", nil)
			if err != nil {
				t.Fatal(err)
			}
			if _, err = writer.Append(ctx, sessions.Entry{Kind: "session_header", ID: "s1"}); err != nil {
				t.Fatal(err)
			}
			if err = writer.Close(); err != nil {
				t.Fatal(err)
			}
			d.business.control = func(ctx context.Context, sid string) (runnerControlState, error) {
				h, err := sessions.ReadRootMetadataAt(writes.Workspace, sid)
				return runnerControlState{Status: "created", Source: "runner", AdmissionLogSeq: sessions.AdmissionLogSeq(h)}, err
			}
			ids := []string{}
			for _, request := range []string{"one", "two", "three"} {
				receipt, err := d.business.store.EnqueueInput(ctx, "s1", request, json.RawMessage(`"`+request+`"`), json.RawMessage(`{"batch_key":"same","queue_when_running":true}`), nil, "")
				if err != nil {
					t.Fatal(err)
				}
				ids = append(ids, receipt.Items[len(receipt.Items)-1].ID)
			}
			if window == "after-binding" {
				if _, err := d.business.store.ClaimBatch(ctx, "s1", ids[0], ids[1:]); err != nil {
					t.Fatal(err)
				}
			} else if window == "lost-command-ack" {
				original := d.business.command
				failed := false
				d.business.command = func(ctx context.Context, sid string, command runner.Command) error {
					if err := original(ctx, sid, command); err != nil {
						return err
					}
					if !failed {
						failed = true
						return errors.New("lost command ACK")
					}
					return nil
				}
				if err := d.dispatch(ctx, "s1"); err == nil {
					t.Fatal("injected loss was not observed")
				}
				if len(pendingQueueRuns(t, d.queue)) != 0 {
					t.Fatal("leader started before every follower was queued")
				}
				d.business.command = original
			}
			// A new dispatcher owns no process-local sent markers. The durable binding
			// and command IDs are sufficient to resume the same group.
			restart := &queueDispatcher{business: d.business, history: d.history, prepare: d.prepare, queue: d.queue, key: d.key}
			originalPrepare := restart.prepare
			restart.prepare = func(ctx context.Context, in, out any) error {
				commands, err := d.queue.ReadCommandsAfter(ctx, "s1", "0")
				if err != nil {
					return err
				}
				seen := map[string]bool{}
				for _, command := range commands {
					seen[command.Command.ID] = true
				}
				if !seen[ids[1]] || !seen[ids[2]] {
					t.Fatal("leader preparation preceded durable follower commands")
				}
				return originalPrepare(ctx, in, out)
			}
			if err := restart.dispatch(ctx, "s1"); err != nil {
				t.Fatal(err)
			}
			if err := d.queue.Init(ctx); err != nil {
				t.Fatal(err)
			}
			claims, err := d.queue.ClaimNew(ctx, "batch-fixture", 2)
			if err != nil || len(claims) != 1 {
				t.Fatalf("claims: %+v %v", claims, err)
			}
			model := &queueDispatchModel{}
			engine := loop.Engine{Redis: d.queue, Workspace: writes.Workspace, RunnerID: "batch-fixture", ServiceKey: d.key, UserLimit: 2, Model: model, Server: replayPublicServer{}, NewTools: func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (loop.Tool, error) {
				return replayPublicTools{}, nil
			}}
			if window == "economic-busy-before-start" {
				writer, err := sessions.OpenWriter(writes.Workspace, "s1", nil)
				if err != nil {
					t.Fatal(err)
				}
				start, _ := sessions.RunStartEntry("economic-maintenance", json.RawMessage(`{"start_reason":"manual-compaction"}`))
				end, _ := sessions.RunEndEntry("economic-maintenance", sessions.RunOutcome{Status: "completed", FinishReason: "compaction_skipped", CompactionRun: true})
				if _, err = writer.AppendBatch(ctx, []sessions.Entry{start, end}); err != nil {
					t.Fatal(err)
				}
				if err = writer.Close(); err != nil {
					t.Fatal(err)
				}
				// The maintenance changed admission after enqueue, so the original
				// owner must refuse without appending any member of this group.
				_ = engine.Run(ctx, claims[0])
				oldRun := claims[0].Request.RunID
				history, err := d.history(ctx, "s1")
				if err != nil {
					t.Fatal(err)
				}
				_, _, _, busy := queueAttemptHistory(history, oldRun)
				if !busy {
					t.Fatal("maintenance did not reject stale admission")
				}
				for _, request := range []string{"one", "two", "three"} {
					evidence, err := sessions.ReadRequestEvidenceAt(writes.Workspace, "s1", request)
					if err != nil || evidence.Status != "not_found" {
						t.Fatalf("premature consumption %s: %+v %v", request, evidence, err)
					}
				}
				for i := 0; i < 2; i++ {
					if err = restart.dispatch(ctx, "s1"); err != nil {
						t.Fatal(err)
					}
				}
				snapshot, err := d.business.store.State(ctx, "s1")
				if err != nil || snapshot.Paused {
					t.Fatalf("batch paused: %+v %v", snapshot, err)
				}
				claims, err = d.queue.ClaimNew(ctx, "batch-fixture", 2)
				if err != nil || len(claims) != 1 || claims[0].Request.RunID == oldRun {
					t.Fatalf("fresh admission: %+v %v", claims, err)
				}
			}
			if err := engine.Run(ctx, claims[0]); err != nil {
				t.Fatal(err)
			}
			history, err := sessions.ReadRootHistoryAt(writes.Workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			for _, request := range []string{"one", "two", "three"} {
				evidence, err := sessions.ReadRequestEvidenceAt(writes.Workspace, "s1", request)
				if err != nil || evidence.Status != "consumed" || evidence.ExecutionID != claims[0].Request.RunID {
					t.Fatalf("%s: %+v %v history=%+v", request, evidence, err, history.Entries)
				}
			}
			if model.calls != 1 {
				t.Fatalf("model calls=%d", model.calls)
			}
		})
	}
}

func TestNativeAnswerRejectionIsAuthoritativeAndDoesNotOverrideAcceptedIdentity(t *testing.T) {
	d, _ := dispatchFixture(t)
	d.business.access = func(context.Context, string, string) (string, error) { return "owner", nil }
	ctx := context.Background()
	options := json.RawMessage(`{"askuser_answer":{"tool_call_id":"expired","selections":{},"custom":{}}}`)
	normalized, err := normalizeSendOptions(options)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = d.business.store.EnqueueInput(ctx, "s1", "already-accepted", json.RawMessage(`"answer"`), normalized, nil, ""); err != nil {
		t.Fatal(err)
	}
	for _, request := range []string{"new-answer", "already-accepted"} {
		value, err := d.business.handlers()["chat:append"](ctx, socketiogateway.Identity{UserID: "u"}, []any{map[string]any{"session_id": "s1", "client_request_id": request, "message": "answer", "options": options}})
		if err != nil {
			t.Fatal(err)
		}
		reply := value.(map[string]any)
		if request == "new-answer" {
			if reply["status"] != "rejected" || reply["code"] != "no_pending_question" {
				t.Fatalf("expired question admitted: %+v", reply)
			}
			receipt, err := d.business.store.Prepared(ctx, "s1", request)
			if err != nil || receipt.Status == "accepted" {
				t.Fatalf("rejected intent persisted: %+v %v", receipt, err)
			}
		} else if reply["status"] != "ok" {
			t.Fatalf("lost ACK was retroactively rejected: %+v", reply)
		}
	}
}

func TestClaimedNativeAnswerRecoversWhileOriginalQuestionStillWaits(t *testing.T) {
	for _, window := range []string{"after-claim", "temporary-preparation", "after-answer-prepared"} {
		t.Run(window, func(t *testing.T) {
			d, writes := dispatchFixture(t)
			ctx := context.Background()
			writer, err := sessions.OpenWriter(writes.Workspace, "s1", nil)
			if err != nil {
				t.Fatal(err)
			}
			start, _ := sessions.RunStartEntry("original-question", json.RawMessage(`{"mode":"executing"}`))
			end, _ := sessions.RunEndEntry("original-question", sessions.RunOutcome{Status: "waiting_for_input", FinishReason: "paused", PauseToolData: json.RawMessage(`{"tool_call_id":"native-q","name":"builtin:AskUserQuestion"}`)})
			for _, entry := range []sessions.Entry{{Kind: "session_header", ID: "s1"}, start, {Kind: "message", ID: "question", LoopName: "root", Message: json.RawMessage(`{"role":"assistant","tool_calls":[{"id":"native-q","type":"function","function":{"name":"AskUserQuestion","arguments":"{\"questions\":[{\"question\":\"Continue?\",\"options\":[{\"label\":\"Yes\"}]}]}"}}]}`)}, end} {
				if _, err = writer.Append(ctx, entry); err != nil {
					t.Fatal(err)
				}
			}
			if err = writer.Close(); err != nil {
				t.Fatal(err)
			}
			d.business.control = func(ctx context.Context, sid string) (runnerControlState, error) {
				return readRunnerControlState(ctx, writes.Workspace, testRootMetadataReader(writes.Workspace), d.business.store.DB, false, runnerStateRequest{SessionID: sid})
			}
			if _, err = d.business.store.EnqueueInput(ctx, "s1", "next-request", json.RawMessage(`"next input"`), json.RawMessage(`{"queue_when_running":true,"release_native_wait":false}`), nil, ""); err != nil {
				t.Fatal(err)
			}
			if err = d.dispatch(ctx, "s1"); err != nil {
				t.Fatal(err)
			}
			pending, err := d.business.store.Prepared(ctx, "s1", "next-request")
			historyBeforeAnswer, historyErr := d.history(ctx, "s1")
			control := sessions.ActiveBusinessRun(historyBeforeAnswer)
			if err != nil || historyErr != nil || pending.QueueStatus != "pending" ||
				len(pendingQueueRuns(t, d.queue)) != 0 || control == nil || sessions.BusinessRunStatus(*control) != "waiting_for_input" {
				t.Fatalf("ordinary input advanced a native wait: receipt=%+v historyErr=%v err=%v", pending, historyErr, err)
			}
			questions := sessions.PendingQuestions(historyBeforeAnswer)
			if len(questions) != 1 || questions[0].ToolCallID != "native-q" || questions[0].Answered {
				t.Fatalf("original question was not preserved: %+v", questions)
			}
			options := json.RawMessage(`{"askuser_answer":{"tool_call_id":"native-q","selections":{"0":[0]},"custom":{}},"context_sources":[],"context_attachments":[{"id":"frozen-input","label":"Original selection","content":"frozen context"}]}`)
			snapshot, err := d.business.store.EnqueueInput(ctx, "s1", "answer-request", json.RawMessage(`"Yes"`), options, nil, "")
			if err != nil {
				t.Fatal(err)
			}
			answerID := snapshot.Items[1].ID
			if window == "after-answer-prepared" {
				d.key = []byte("invalid-key") // Fail encryption after durable answer preparation, before SubmitRun.
			}
			fail := window == "temporary-preparation"
			d.prepare = func(_ context.Context, in, out any) error {
				if fail {
					fail = false
					return &serverapi.StatusError{Code: 503}
				}
				request := in.(map[string]any)
				var options sendQueueOptions
				if err := json.Unmarshal(request["options"].(json.RawMessage), &options); err != nil {
					return err
				}
				data, err := json.Marshal(map[string]any{"input": map[string]any{"message": request["message"], "command_id": request["command_id"], "client_request_id": request["client_request_id"], "context_sources": options.ContextSources, "context_attachments": options.Attachments}, "askuser_answer": options.Answer})
				if err != nil {
					return err
				}
				return json.Unmarshal(data, out)
			}
			if window == "after-claim" {
				if _, err = d.business.store.ClaimBatch(ctx, "s1", answerID, nil); err != nil {
					t.Fatal(err)
				}
			} else {
				if err = d.dispatch(ctx, "s1"); err == nil {
					t.Fatal("pre-submit failure was not injected")
				}
			}
			if window == "after-answer-prepared" {
				count, err := RecoverRunnerAnswer(ctx, writes.Workspace, d.queue, "s1", "u")
				if err != nil || count != 0 || len(pendingQueueRuns(t, d.queue)) != 0 {
					t.Fatalf("standalone recovery stole queue input: %d %v", count, err)
				}
				d.key = make([]byte, 32)
			}
			before, err := d.business.store.Prepared(ctx, "s1", "answer-request")
			if err != nil || before.ExecutionID == nil || before.QueueStatus != "claimed" {
				t.Fatalf("claim: %+v %v", before, err)
			}
			restart := &queueDispatcher{business: d.business, history: d.history, prepare: d.prepare, queue: d.queue, key: d.key}
			if err = restart.dispatch(ctx, "s1"); err != nil {
				t.Fatal(err)
			}
			queued := pendingQueueRuns(t, d.queue)
			if len(queued) != 1 || queued[0].RunID != *before.ExecutionID || queued[0].Input.ClientRequestID != "answer-request" {
				t.Fatalf("restored original identity: %+v", queued)
			}
			if queued[0].Input.CommandID != answerID || string(queued[0].Input.ContextSources) != "[]" || !strings.Contains(string(queued[0].Input.ContextAttachments), "frozen context") {
				t.Fatalf("recovery lost full frozen input: %+v", queued[0].Input)
			}
			if err = d.queue.Init(ctx); err != nil {
				t.Fatal(err)
			}
			engine := loop.Engine{Redis: d.queue, Workspace: writes.Workspace, RunnerID: "answer-fixture", ServiceKey: d.key, UserLimit: 2, Model: &queueDispatchModel{}, Server: replayPublicServer{}, NewTools: func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (loop.Tool, error) {
				return replayPublicTools{}, nil
			}}
			for _, request := range []string{"answer-request", "next-request"} {
				claims, err := d.queue.ClaimNew(ctx, "answer-fixture", 1)
				if err != nil || len(claims) != 1 {
					t.Fatalf("claim %s: %+v %v", request, claims, err)
				}
				if err = engine.Run(ctx, claims[0]); err != nil {
					t.Fatal(err)
				}
				evidence, err := sessions.ReadRequestEvidenceAt(writes.Workspace, "s1", request)
				if err != nil || evidence.Status != "consumed" || evidence.ExecutionID != claims[0].Request.RunID {
					t.Fatalf("%s: %+v %v", request, evidence, err)
				}
				if err = restart.dispatch(ctx, "s1"); err != nil {
					t.Fatal(err)
				}
			}
			history, err := sessions.ReadRootHistoryAt(writes.Workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			users, answers := 0, 0
			for _, entry := range history.Entries {
				var id string
				_ = json.Unmarshal(entry.Extra["client_request_id"], &id)
				if id == "answer-request" {
					if entry.Kind == "ask_user_answer" {
						answers++
					}
					var message struct {
						Role string `json:"role"`
					}
					_ = json.Unmarshal(entry.Message, &message)
					if entry.Kind == "message" && message.Role == "user" {
						users++
					}
				}
			}
			if users != 1 || answers != 1 {
				t.Fatalf("duplicate answer consumption: users=%d answers=%d", users, answers)
			}
		})
	}
}
