package server

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
	"github.com/blade-hq/blade-agent/ba/internal/socketiogateway"
	"github.com/gorilla/websocket"
	"github.com/redis/go-redis/v9"
)

func dispatchFixture(t *testing.T) (*queueDispatcher, runner.HistoryWrites) {
	t.Helper()
	return dispatchFixtureDB(t, false)
}

func dispatchFixtureDB(t *testing.T, postgres bool) (*queueDispatcher, runner.HistoryWrites) {
	t.Helper()
	c, writes := finalizationFixtureDB(t, postgres)
	for _, query := range []string{`ALTER TABLE sessions ADD COLUMN replay_state TEXT`, `UPDATE sessions SET user_id='u'`} {
		if _, err := c.DB.Exec(query); err != nil {
			t.Fatal(err)
		}
	}
	createChatQueueTables(t, c.DB)
	c = WithRunnerQueueSettlement(c)
	q := queueBusiness{store: chatqueue.Store{DB: c.DB, Postgres: postgres}, workspace: writes.Workspace, reconcile: c.Consume, control: func(context.Context, string) (runnerControlState, error) {
		return runnerControlState{Status: "created", Source: "runner"}, nil
	}, command: func(ctx context.Context, sid string, cmd runner.Command) error {
		_, err := writes.Queue.SendCommand(ctx, sid, cmd)
		return err
	}}
	d := &queueDispatcher{business: q, queue: writes.Queue, key: make([]byte, 32), history: func(_ context.Context, sid string) (sessions.History, error) {
		return sessions.ReadRootMetadataAt(writes.Workspace, sid)
	}}
	d.prepare = func(_ context.Context, in, out any) error {
		request := in.(map[string]any)
		data, err := json.Marshal(map[string]any{"input": map[string]any{"message": request["message"], "command_id": request["command_id"], "client_request_id": request["client_request_id"]}, "runtime_env": map[string]string{"APP_SECRET": "private"}})
		if err != nil {
			return err
		}
		return json.Unmarshal(data, out)
	}
	return d, writes
}

func pendingQueueRuns(t *testing.T, q runner.Redis) []runner.RunRequest {
	t.Helper()
	records, err := q.Client.XRange(context.Background(), "runs:pending", "-", "+").Result()
	if err != nil {
		t.Fatal(err)
	}
	runs := []runner.RunRequest{}
	for _, record := range records {
		var run runner.RunRequest
		if err := json.Unmarshal([]byte(record.Values["payload"].(string)), &run); err != nil {
			t.Fatal(err)
		}
		runs = append(runs, run)
	}
	return runs
}

func TestPausedQueueDispatchDoesNotDecodePendingPayloads(t *testing.T) {
	d, _ := dispatchFixture(t)
	ctx := context.Background()
	request := "pending-request"
	if _, err := d.business.store.Enqueue(ctx, "s1", "pending", &request, json.RawMessage(`{}`)); err != nil {
		t.Fatal(err)
	}
	if _, err := d.business.store.Pause(ctx, "s1", true, nil, false); err != nil {
		t.Fatal(err)
	}
	// A poison payload makes an accidental full snapshot observable without
	// timing assertions or a huge fixture. Public snapshots still decode it.
	if _, err := d.business.store.DB.Exec(`UPDATE prepared_chat_requests SET payload='invalid-json'`); err != nil {
		t.Fatal(err)
	}
	d.business.broadcast = func(context.Context, string, string, any) error {
		t.Fatal("unchanged paused queue was broadcast")
		return nil
	}
	if err := d.dispatch(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	if len(pendingQueueRuns(t, d.queue)) != 0 {
		t.Fatal("paused queue started a run")
	}
	if _, err := d.business.store.Snapshot(ctx, "s1"); err == nil {
		t.Fatal("public snapshot stopped decoding pending payloads")
	}
}

func TestPausedQueueDispatchStillSettlesCompletedClaim(t *testing.T) {
	d, _ := dispatchFixture(t)
	ctx := context.Background()
	if _, err := d.business.store.Enqueue(ctx, "s1", "claimed", nil, nil); err != nil {
		t.Fatal(err)
	}
	claim, err := d.business.store.Claim(ctx, "s1")
	if err != nil || claim == nil {
		t.Fatalf("claim: %+v %v", claim, err)
	}
	if _, err := d.business.store.Enqueue(ctx, "s1", "next", nil, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := d.business.store.Pause(ctx, "s1", true, nil, false); err != nil {
		t.Fatal(err)
	}
	end, err := sessions.RunEndEntry(*claim.ExecutionID, sessions.RunOutcome{Status: "completed"})
	if err != nil {
		t.Fatal(err)
	}
	d.history = func(context.Context, string) (sessions.History, error) {
		return sessions.HistoryFromEntries([]sessions.Entry{end}), nil
	}
	if err := d.dispatch(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	item, err := d.business.store.Item(ctx, "s1", claim.ID)
	if err != nil || item.Status != chatqueue.Consumed {
		t.Fatalf("paused claim was not settled: %+v %v", item, err)
	}
	snapshot, err := d.business.store.Snapshot(ctx, "s1")
	if err != nil || !snapshot.Paused || len(snapshot.Items) != 1 || len(pendingQueueRuns(t, d.queue)) != 0 {
		t.Fatalf("paused queue advanced: %+v %v", snapshot, err)
	}
}

func TestQueueDispatchRestartReusesRunAndReceiptUntilTerminal(t *testing.T) {
	d, writes := dispatchFixture(t)
	ctx := context.Background()
	request := "request-1"
	snapshot, err := d.business.store.Enqueue(ctx, "s1", "run once", &request, json.RawMessage(`{}`))
	if err != nil {
		t.Fatal(err)
	}
	if err = d.scan(ctx); err != nil {
		t.Fatal(err)
	}
	runs := pendingQueueRuns(t, d.queue)
	if len(runs) != 1 {
		t.Fatalf("not dispatched: %+v", runs)
	}
	first := runs[0]
	if first.Input.CommandID != snapshot.Items[0].ID || first.Input.ClientRequestID != request {
		t.Fatalf("receipt identity changed: %+v", first)
	}
	secrets, err := serviceauth.DecryptRuntimeSecrets(d.key, "s1", first.RunID, first.RuntimeEnv)
	if err != nil || secrets.RuntimeEnv["APP_SECRET"] != "private" {
		t.Fatalf("environment not protected: %+v %v", secrets, err)
	}
	if err = d.scan(ctx); err != nil {
		t.Fatal(err)
	}
	if len(pendingQueueRuns(t, d.queue)) != 1 {
		t.Fatal("live dispatcher republished accepted attempt")
	}
	restarted := &queueDispatcher{business: d.business, queue: d.queue, key: d.key, history: d.history, prepare: d.prepare}
	if err = restarted.scan(ctx); err != nil {
		t.Fatal(err)
	}
	runs = pendingQueueRuns(t, d.queue)
	if len(runs) != 2 || runs[1].RunID != first.RunID || runs[1].Input.CommandID != first.Input.CommandID {
		t.Fatalf("restart replaced immutable attempt: %+v", runs)
	}
	writer, err := writes.Open(ctx, "s1")
	if err != nil {
		t.Fatal(err)
	}
	start, _ := sessions.RunStartEntry(first.RunID, json.RawMessage(`{"mode":"executing","client_request_id":"request-1"}`))
	writer.Append(ctx, start)
	writer.Append(ctx, sessions.Entry{ID: "received", Kind: "message", Message: json.RawMessage(`{"role":"user","content":"run once"}`), Extra: map[string]json.RawMessage{"command_id": json.RawMessage(`"` + first.Input.CommandID + `"`), "client_request_id": json.RawMessage(`"` + request + `"`), "input_run_id": json.RawMessage(`"` + first.RunID + `"`)}})
	end, _ := sessions.RunEndEntry(first.RunID, sessions.RunOutcome{Status: "completed"})
	writer.Append(ctx, end)
	writer.Close()
	root := filepath.Join(writes.Workspace, ".resource-meta", "s1", "channel-context")
	if err = os.MkdirAll(root, 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(root, contextRequestName(request)), []byte(`{"context":{"channel":"test"}}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err = restarted.scan(ctx); err != nil {
		t.Fatal(err)
	}
	item, err := d.business.store.Item(ctx, "s1", snapshot.Items[0].ID)
	if err != nil || item.Status != chatqueue.Consumed {
		t.Fatalf("receipt not settled: %+v %v", item, err)
	}
	if exists, err := queueRequestContextExists(writes.Workspace, "s1", request); err != nil || exists {
		t.Fatalf("terminal context retained: %v %v", exists, err)
	}
	if len(pendingQueueRuns(t, d.queue)) != 2 {
		t.Fatal("terminal attempt resubmitted")
	}
	// The completed session is no longer recoverable, but its previous live
	// dispatcher's attempt marker must still be removed by recovery scanning.
	if err = d.scan(ctx); err != nil {
		t.Fatal(err)
	}
	if _, ok := d.sent.Load("s1"); ok {
		t.Fatal("completed session retained attempt markers")
	}
}

func TestQueueDispatchUnknownPreparationAndReplayOwnership(t *testing.T) {
	for _, kind := range []string{"sandbox", "replay"} {
		t.Run(kind, func(t *testing.T) {
			d, _ := dispatchFixture(t)
			ctx := context.Background()
			snapshot, err := d.business.store.Enqueue(ctx, "s1", "pending", nil, nil)
			if err != nil {
				t.Fatal(err)
			}
			if kind == "replay" {
				if _, err := d.business.store.DB.Exec(`INSERT INTO sessions(id,user_id,status) VALUES ('source','u','completed');
					UPDATE sessions SET replay_state='{"status":"replay","mode":"sandbox_files_only","source_session_id":"source","next_source_entry_id":"line"}' WHERE id='s1'`); err != nil {
					t.Fatal(err)
				}
				root := filepath.Join(d.business.workspace, "source")
				for _, directory := range []string{"workspace", ".blade/history"} {
					if err := os.MkdirAll(filepath.Join(root, directory), 0700); err != nil {
						t.Fatal(err)
					}
				}
				if err := os.WriteFile(filepath.Join(root, ".blade/history/session.jsonl"),
					[]byte("{\"kind\":\"message\",\"id\":\"line\",\"message\":{\"role\":\"user\",\"content\":\"pending\"}}\n"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			prepare := d.prepare
			calls := 0
			d.prepare = func(context.Context, any, any) error { calls++; return &serverapi.StatusError{Code: 503} }
			if err = d.scan(ctx); err != nil {
				t.Fatal(err)
			}
			item, err := d.business.store.Item(ctx, "s1", snapshot.Items[0].ID)
			if err != nil {
				t.Fatal(err)
			}
			if kind == "replay" {
				runs := pendingQueueRuns(t, d.queue)
				if calls != 0 || item.Status != chatqueue.Claimed || len(runs) != 1 || runs[0].Input.StartReason != "replay" {
					t.Fatalf("replay did not use the shared Go owner: %+v %+v", item, runs)
				}
				return
			}
			if item.Status != chatqueue.Claimed || item.Error == nil || item.ExecutionID == nil {
				t.Fatalf("transient preparation lost attempt: %+v", item)
			}
			id := *item.ExecutionID
			d.prepare = prepare
			if err = d.scan(ctx); err != nil {
				t.Fatal(err)
			}
			runs := pendingQueueRuns(t, d.queue)
			if len(runs) != 1 || runs[0].RunID != id {
				t.Fatalf("retry changed run: %+v", runs)
			}
		})
	}
}

func TestQueueDispatchDefinitePreparationPausesWithoutLosingRecoveredIdentity(t *testing.T) {
	for _, preparation := range []struct {
		name    string
		err     error
		message string
	}{
		{"model", &serverapi.StatusError{Code: 422, Body: `{"detail":"model unavailable"}`}, "model unavailable"},
		{"expired-question", ErrNoPendingQuestion, "消息未能开始，请稍后重试"},
		{"old-child-question", ErrOldChildQuestion, "消息未能开始，请稍后重试"},
		{"validation-list", &serverapi.StatusError{Code: 422, Body: `{"detail":[{"msg":"invalid option"}]}`}, "消息未能开始，请稍后重试"},
		{"invalid-body", &serverapi.StatusError{Code: 422, Body: `invalid`}, "消息未能开始，请稍后重试"},
	} {
		for _, recovered := range []bool{false, true} {
			name := "first-attempt"
			if recovered {
				name = "recovered-attempt"
			}
			t.Run(preparation.name+"/"+name, func(t *testing.T) {
				d, _ := dispatchFixture(t)
				ctx := context.Background()
				snapshot, err := d.business.store.Enqueue(ctx, "s1", "keep this input", nil, nil)
				if err != nil {
					t.Fatal(err)
				}
				var originalRun string
				if recovered {
					claim, err := d.business.store.Claim(ctx, "s1")
					if err != nil || claim == nil || claim.ExecutionID == nil {
						t.Fatalf("claim: %+v %v", claim, err)
					}
					originalRun = *claim.ExecutionID
				}
				prepare := d.prepare
				calls := 0
				d.prepare = func(context.Context, any, any) error {
					calls++
					return preparation.err
				}
				d.scan(ctx)
				paused, err := d.business.store.Snapshot(ctx, "s1")
				if err != nil || !paused.Paused || paused.PauseReason == nil || *paused.PauseReason != "run_failed" {
					t.Fatalf("deterministic error kept retrying: %+v %v", paused, err)
				}
				item, err := d.business.store.Item(ctx, "s1", snapshot.Items[0].ID)
				if err != nil || item.Content != "keep this input" {
					t.Fatalf("input lost: %+v %v", item, err)
				}
				if item.Error == nil || *item.Error != preparation.message {
					t.Fatalf("preparation error hidden: %+v", item)
				}
				if recovered && (item.Status != chatqueue.Claimed || item.ExecutionID == nil || *item.ExecutionID != originalRun) {
					t.Fatalf("uncertain delivery replaced its identity: %+v", item)
				}
				if !recovered && (item.Status != chatqueue.Pending || item.ExecutionID != nil) {
					t.Fatalf("unsent input was not returned to pending: %+v", item)
				}
				for range 3 {
					d.scan(ctx)
				}
				current, err := d.business.store.Snapshot(ctx, "s1")
				if err != nil || calls != 1 || current.Revision != paused.Revision || len(pendingQueueRuns(t, d.queue)) != 0 {
					t.Fatalf("paused queue kept mutating: calls=%d before=%d after=%d %v", calls, paused.Revision, current.Revision, err)
				}
				d.prepare = prepare
				if _, err = d.business.store.Pause(ctx, "s1", false, nil, false); err != nil {
					t.Fatal(err)
				}
				d.scan(ctx)
				runs := pendingQueueRuns(t, d.queue)
				if len(runs) != 1 || recovered && runs[0].RunID != originalRun {
					t.Fatalf("resume lost original execution: %+v", runs)
				}
			})
		}
	}
}

func TestQueueDispatchTransientPreparationStillRetries(t *testing.T) {
	for _, code := range []int{408, 429, 503} {
		t.Run(fmt.Sprint(code), func(t *testing.T) {
			d, _ := dispatchFixture(t)
			ctx := context.Background()
			if _, err := d.business.store.Enqueue(ctx, "s1", "retry later", nil, nil); err != nil {
				t.Fatal(err)
			}
			calls := 0
			d.prepare = func(context.Context, any, any) error { calls++; return &serverapi.StatusError{Code: code} }
			for range 2 {
				d.scan(ctx)
			}
			snapshot, err := d.business.store.Snapshot(ctx, "s1")
			if err != nil || snapshot.Paused || calls != 2 {
				t.Fatalf("temporary failure became permanent: %+v calls=%d %v", snapshot, calls, err)
			}
		})
	}
}

func TestQueueDispatchRejectedAndPausedClaimsNeverStartAnotherRun(t *testing.T) {
	d, _ := dispatchFixture(t)
	ctx := context.Background()
	snapshot, err := d.business.store.Enqueue(ctx, "s1", "first", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	_, err = d.business.store.Enqueue(ctx, "s1", "second", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	claim, err := d.business.store.Claim(ctx, "s1")
	if err != nil || claim == nil {
		t.Fatal(err)
	}
	reason := "user_stop"
	if _, err = d.business.store.Pause(ctx, "s1", true, &reason, false); err != nil {
		t.Fatal(err)
	}
	if err = d.scan(ctx); err != nil {
		t.Fatal(err)
	}
	if len(pendingQueueRuns(t, d.queue)) != 0 {
		t.Fatal("paused claim was dispatched")
	}
	if _, err = d.business.store.Pause(ctx, "s1", false, nil, false); err != nil {
		t.Fatal(err)
	}
	d.history = func(context.Context, string) (sessions.History, error) {
		return sessions.HistoryFromEntries([]sessions.Entry{{Kind: "run_rejected", Extra: map[string]json.RawMessage{"run_id": json.RawMessage(`"` + *claim.ExecutionID + `"`)}}}), nil
	}
	if err = d.dispatch(ctx, "s1"); err != nil && !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
	current, err := d.business.store.Snapshot(ctx, "s1")
	if err != nil || !current.Paused || len(current.Items) != 2 || current.Items[0].ID != snapshot.Items[0].ID {
		t.Fatalf("rejection released next input: %+v %v", current, err)
	}
	if len(pendingQueueRuns(t, d.queue)) != 0 {
		t.Fatal("rejected queue continued automatically")
	}
}

func TestQueueDispatchPlanApprovalRejection(t *testing.T) {
	testQueueDispatchPlanApprovalRejection(t, false)
}

func TestPostgresQueueDispatchPlanApprovalRejection(t *testing.T) {
	testQueueDispatchPlanApprovalRejection(t, true)
}

func testQueueDispatchPlanApprovalRejection(t *testing.T, postgres bool) {
	t.Helper()
	for _, reason := range []string{"plan_changed", "plan_already_approved"} {
		t.Run(reason, func(t *testing.T) {
			d, writes := dispatchFixtureDB(t, postgres)
			ctx := context.Background()
			store := d.business.store
			enqueueApproval := func(request string, revision int, tip string) chatqueue.Snapshot {
				t.Helper()
				options := fmt.Appendf(nil, `{"mode_override":"executing","next_turn_only":true,"approve_plan":{"plan_id":"p","revision":%d,"expected_branch_tip":%q}}`, revision, tip)
				snapshot, err := store.EnqueueInput(ctx, "s1", request, json.RawMessage(`"approve plan"`), options, nil, "")
				if err != nil {
					t.Fatal(err)
				}
				return snapshot
			}
			approval := enqueueApproval("approval", 1, "old-tip").Items[0]
			next, err := store.Enqueue(ctx, "s1", "ordinary follow-up", nil, nil)
			if err != nil {
				t.Fatal(err)
			}
			followup := next.Items[1]
			if err = d.dispatch(ctx, "s1"); err != nil {
				t.Fatal(err)
			}
			runs := pendingQueueRuns(t, d.queue)
			if len(runs) != 1 || runs[0].Input.CommandID != approval.ID {
				t.Fatalf("approval did not dispatch: %+v", runs)
			}
			writer, err := writes.Open(ctx, "s1")
			if err != nil {
				t.Fatal(err)
			}
			_, appendErr := writer.Append(ctx, sessions.Entry{Kind: "run_rejected", Extra: map[string]json.RawMessage{
				"run_id": json.RawMessage(fmt.Appendf(nil, "%q", runs[0].RunID)),
				"reason": json.RawMessage(fmt.Appendf(nil, "%q", reason)),
			}})
			if err = errors.Join(appendErr, writer.Close()); err != nil {
				t.Fatal(err)
			}
			if err = d.dispatch(ctx, "s1"); err != nil {
				t.Fatal(err)
			}
			item, err := store.Item(ctx, "s1", approval.ID)
			if err != nil {
				t.Fatal(err)
			}
			snapshot, err := store.Snapshot(ctx, "s1")
			if err != nil {
				t.Fatal(err)
			}
			runs = pendingQueueRuns(t, d.queue)
			if reason == "plan_already_approved" {
				if item.Status != chatqueue.Cancelled || item.Error != nil || snapshot.Paused ||
					len(runs) != 2 || runs[1].Input.CommandID != followup.ID {
					t.Fatalf("duplicate approval blocked follow-up: item=%+v queue=%+v runs=%d", item, snapshot, len(runs))
				}
				return
			}
			if item.Status != chatqueue.Pending || item.Error == nil || *item.Error != "计划已更新，请重新确认" ||
				!snapshot.Paused || snapshot.PauseReason == nil || *snapshot.PauseReason != "run_failed" || len(runs) != 1 {
				t.Fatalf("stale approval did not pause dispatch: item=%+v queue=%+v runs=%d", item, snapshot, len(runs))
			}
			if _, err = store.Cancel(ctx, "s1", item.ID, &item.Version); err != nil {
				t.Fatal(err)
			}
			enqueueApproval("retry", 2, "current-tip")
			if _, err = store.Pause(ctx, "s1", false, nil, false); err != nil {
				t.Fatal(err)
			}
			if err = d.dispatch(ctx, "s1"); err != nil {
				t.Fatal(err)
			}
			runs = pendingQueueRuns(t, d.queue)
			if len(runs) != 2 || runs[1].Input.ClientRequestID != "retry" || runs[1].Input.ApprovePlan == nil ||
				runs[1].Input.ApprovePlan.Revision != 2 || runs[1].Input.ApprovePlan.ExpectedBranchTip != "current-tip" {
				t.Fatalf("updated approval did not dispatch ahead of follow-up: %+v", runs)
			}
		})
	}
}

func contextRequestName(request string) string {
	digest := sha256.Sum256([]byte(request))
	return hex.EncodeToString(digest[:]) + ".json"
}

type queueDispatchModel struct {
	calls   int
	onFirst func()
}

func (m *queueDispatchModel) Complete(context.Context, llm.Request, func(llm.DeltaEvent)) (llm.Message, error) {
	m.calls++
	if m.calls == 1 && m.onFirst != nil {
		m.onFirst()
	}
	return llm.Message{Role: "assistant", Content: "completed"}, nil
}

func TestQueueDispatchRecoveredDeliveryExecutesOnlyOnceInRealGoLoop(t *testing.T) {
	d, writes := dispatchFixture(t)
	ctx := context.Background()
	if _, err := d.business.store.Enqueue(ctx, "s1", "one execution", nil, nil); err != nil {
		t.Fatal(err)
	}
	if err := d.scan(ctx); err != nil {
		t.Fatal(err)
	}
	restart := &queueDispatcher{business: d.business, history: d.history, prepare: d.prepare, queue: d.queue, key: d.key}
	if err := restart.scan(ctx); err != nil {
		t.Fatal(err)
	}
	deliveries := pendingQueueRuns(t, d.queue)
	if len(deliveries) != 2 {
		t.Fatalf("missing recovered delivery: %+v", deliveries)
	}
	model := &queueDispatchModel{}
	engine := loop.Engine{Redis: d.queue, Workspace: writes.Workspace, RunnerID: "queue-fixture", ServiceKey: d.key, UserLimit: 2, Model: model, Server: replayPublicServer{}, NewTools: func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (loop.Tool, error) {
		return replayPublicTools{}, nil
	}}
	if err := d.queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	claims, err := d.queue.ClaimNew(ctx, "queue-fixture", 2)
	if err != nil || len(claims) != 2 {
		t.Fatalf("claims: %+v %v", claims, err)
	}
	for _, claim := range claims {
		if err := engine.Run(ctx, claim); err != nil {
			t.Fatal(err)
		}
	}
	if err := d.business.reconcile(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	history, err := d.history(ctx, "s1")
	if err != nil {
		t.Fatal(err)
	}
	count := 0
	for _, entry := range history.Entries {
		var message struct {
			Role string `json:"role"`
		}
		_ = json.Unmarshal(entry.Message, &message)
		if entry.Kind == "message" && message.Role == "user" {
			count++
		}
	}
	if model.calls != 1 || count != 1 {
		t.Fatalf("recovery duplicated work: model=%d messages=%d", model.calls, count)
	}
	snapshot, err := d.business.store.Snapshot(ctx, "s1")
	if err != nil || len(snapshot.Items) != 0 {
		t.Fatalf("receipt not settled: %+v %v", snapshot, err)
	}
}

func TestLegacySocketAppendStartsIdleRunAndSteersIdenticalTextInThatRun(t *testing.T) {
	d, writes := dispatchFixture(t)
	ctx := context.Background()
	d.business.access = func(_ context.Context, user, sid string) (string, error) {
		if user == "u" && sid == "s1" {
			return "owner", nil
		}
		return "", nil
	}
	worker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"generation": "test", "session": map[string]any{"user_id": "u"}})
	}))
	defer worker.Close()
	gateway, err := socketiogateway.New(ctx, d.queue.Client.(*redis.Client).Options(), []string{worker.URL}, nil, func(context.Context, *http.Request) (socketiogateway.Identity, error) {
		// Mirror real interactive browser JWT sessions, which set TrustedOwner=true.
		return socketiogateway.Identity{UserID: "u", TrustedOwner: true}, nil
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer gateway.Close()
	handlers := d.business.handlers()
	gateway.ConfigureBusiness(handlers)
	server := httptest.NewServer(gateway.Handler())
	defer server.Close()
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http")+"/socket.io/?EIO=4&transport=websocket", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	read := func(prefix string) string {
		t.Helper()
		_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
		for {
			_, value, err := conn.ReadMessage()
			if err != nil {
				t.Fatalf("waiting for %s: %v", prefix, err)
			}
			if strings.HasPrefix(string(value), prefix) {
				return string(value)
			}
		}
	}
	send := func(frame string) {
		t.Helper()
		if err := conn.WriteMessage(websocket.TextMessage, []byte(frame)); err != nil {
			t.Fatal(err)
		}
	}
	read("0")
	send(`40{"token":"verified"}`)
	read("40")
	for _, frame := range []string{
		`42["chat:append",{"session_id":"s1","message":"hello","client_request_id":""}]`,
		`42["chat:append",{"session_id":"s1","message":"hello","client_request_id":"  "}]`,
		`42["chat:append",{"session_id":"s1","message":"hello","options":{}}]`,
		`42["chat:append",{"session_id":"s1","message":"hello","attachments":[]}]`,
		`42["chat:append",{"session_id":"other","message":"hello"}]`,
	} {
		send(frame)
		errorFrame := read(`42["system:error",`)
		if !strings.Contains(errorFrame, `"session_id":`) || !strings.Contains(errorFrame, `"message":`) {
			t.Fatalf("undirected append error: %s", errorFrame)
		}
	}
	legacyPayload := map[string]any{"session_id": "s1", "message": "hello"}
	value, err := handlers["chat:append"](ctx, socketiogateway.Identity{UserID: "u"}, []any{legacyPayload})
	if err != nil || value.(map[string]any)["status"] != "rejected" {
		t.Fatalf("direct producer accepted missing ID: %v %v", value, err)
	}
	if snapshot, err := d.business.store.Snapshot(ctx, "s1"); err != nil || len(snapshot.Items) != 0 {
		t.Fatalf("invalid input entered queue: %+v %v", snapshot, err)
	}

	// The published 2608 SDK emits this exact frame without an ACK callback.
	const legacyFrame = `42["chat:append",{"session_id":"s1","message":"hello"}]`
	// An ACK on the next ordered event makes preceding no-ACK processing observable.
	barrier := func() {
		send(`421["chat:queue:list",{"session_id":"s1"}]`)
		read("431[")
	}
	send(legacyFrame)
	barrier()
	if err := d.dispatch(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	runs := pendingQueueRuns(t, d.queue)
	if len(runs) != 1 || !strings.HasPrefix(runs[0].Input.ClientRequestID, "legacy-append-") {
		t.Fatalf("idle append did not dispatch: %+v", runs)
	}
	firstID := runs[0].Input.ClientRequestID
	runID := runs[0].RunID
	model := &queueDispatchModel{onFirst: func() {
		d.business.control = func(context.Context, string) (runnerControlState, error) {
			return runnerControlState{Status: "running", Source: "runner", RunID: runID}, nil
		}
		send(legacyFrame)
		const modernFrame = `422["chat:append",{"session_id":"s1","message":"with ID","client_request_id":"modern","options":{"queue_when_running":false}}]`
		for range 2 {
			send(modernFrame)
			if ack := read("432["); !strings.Contains(ack, `"status":"accepted"`) {
				t.Fatalf("modern append: %s", ack)
			}
		}
		if err := d.dispatch(ctx, "s1"); err != nil {
			t.Fatal(err)
		}
	}}
	engine := loop.Engine{Redis: d.queue, Workspace: writes.Workspace, RunnerID: "legacy", ServiceKey: d.key, UserLimit: 2, Model: model, Server: replayPublicServer{}, NewTools: func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (loop.Tool, error) {
		return replayPublicTools{}, nil
	}}
	if err := d.queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	claims, err := d.queue.ClaimNew(ctx, "legacy", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claims: %+v %v", claims, err)
	}
	if err := engine.Run(ctx, claims[0]); err != nil {
		t.Fatal(err)
	}
	if err := d.business.reconcile(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	history, err := d.history(ctx, "s1")
	if err != nil {
		t.Fatal(err)
	}
	consumed := map[string]int{}
	for _, entry := range history.ActiveBranchEntries() {
		var message struct{ Role string }
		_ = json.Unmarshal(entry.Message, &message)
		if entry.Kind != "message" || message.Role != "user" {
			continue
		}
		var request string
		_ = json.Unmarshal(entry.Extra["client_request_id"], &request)
		consumed[request]++
	}
	if len(consumed) != 3 || consumed[firstID] != 1 || consumed["modern"] != 1 || model.calls < 2 {
		t.Fatalf("consumed inputs: %v", consumed)
	}
	for id, count := range consumed {
		if (id != "modern" && !strings.HasPrefix(id, "legacy-append-")) || count != 1 {
			t.Fatalf("unexpected input identity: %q (%d)", id, count)
		}
		receipt, err := d.business.store.Prepared(ctx, "s1", id)
		if err != nil || receipt.Status != "accepted" || receipt.QueueStatus != chatqueue.Consumed || receipt.ExecutionID == nil || *receipt.ExecutionID != runID {
			t.Fatalf("durable receipt %s: %+v %v", id, receipt, err)
		}
	}
}

func TestPreparedSteerDispatchesDuringRunAndRecoversWithSameIdentity(t *testing.T) {
	for _, tc := range []struct{ steer, paused bool }{{false, false}, {true, false}, {true, true}} {
		t.Run(fmt.Sprintf("steer=%t/paused=%t", tc.steer, tc.paused), func(t *testing.T) {
			d, _ := dispatchFixture(t)
			ctx := context.Background()
			d.business.control = func(context.Context, string) (runnerControlState, error) {
				return runnerControlState{Status: "running", Source: "runner", RunID: "current"}, nil
			}
			request := "request-steer"
			options, err := normalizeSendOptions(json.RawMessage(fmt.Sprintf(`{"queue_when_running":%t,"context_attachments":[{"id":"receipt","label":"报告","content":"完整结果"}]}`, !tc.steer)))
			if err != nil {
				t.Fatal(err)
			}
			snapshot, err := d.business.store.Enqueue(ctx, "s1", "strong password and domain", &request, options)
			if err != nil {
				t.Fatal(err)
			}
			item := snapshot.Items[0]
			if tc.paused {
				if _, err := d.business.store.Pause(ctx, "s1", true, nil, false); err != nil {
					t.Fatal(err)
				}
			}
			commands := []runner.Command{}
			d.business.command = func(_ context.Context, sid string, command runner.Command) error {
				commands = append(commands, command)
				return nil
			}
			if err := d.scan(ctx); err != nil {
				t.Fatal(err)
			}
			if len(pendingQueueRuns(t, d.queue)) != 0 {
				t.Fatal("started a second run")
			}
			if !tc.steer || tc.paused {
				if len(commands) != 0 {
					t.Fatal("explicit or paused queue was steered")
				}
				if tc.paused {
					if _, err := d.business.deliver(ctx, "s1", item.ID, item.Version); err != nil || len(commands) != 1 {
						t.Fatalf("explicit delivery blocked by pause: commands=%v err=%v", commands, err)
					}
				}
				return
			}
			if len(commands) != 1 {
				t.Fatalf("commands=%+v", commands)
			}
			var payload struct {
				RunID       string           `json:"run_id"`
				RequestID   string           `json:"client_request_id"`
				Attachments []map[string]any `json:"context_attachments"`
			}
			if err := json.Unmarshal(commands[0].Payload, &payload); err != nil {
				t.Fatal(err)
			}
			if commands[0].ID != item.ID || commands[0].Kind != "AppendInput" || payload.RunID != "current" || payload.RequestID != request || len(payload.Attachments) != 1 || payload.Attachments[0]["content"] != "完整结果" {
				t.Fatalf("lost steer payload: %+v %+v", commands[0], payload)
			}
			if err := d.scan(ctx); err != nil {
				t.Fatal(err)
			}
			if len(commands) != 1 {
				t.Fatal("live dispatcher resent input")
			}
			restarted := &queueDispatcher{business: d.business, queue: d.queue, key: d.key, history: d.history, prepare: d.prepare}
			if err := restarted.scan(ctx); err != nil {
				t.Fatal(err)
			}
			if len(commands) != 2 || commands[1].ID != commands[0].ID || string(commands[1].Payload) != string(commands[0].Payload) {
				t.Fatalf("recovery replaced the durable input: %+v", commands)
			}
		})
	}
}

func TestQueueNotificationBypassesBlockedGlobalScan(t *testing.T) {
	d, _ := dispatchFixture(t)
	ctx, cancel := context.WithTimeout(context.Background(), 7*time.Second)
	defer cancel()
	if _, err := d.business.store.DB.Exec(`INSERT INTO sessions(id,user_id) VALUES('s2','u')`); err != nil {
		t.Fatal(err)
	}
	request := "pending"
	if _, err := d.business.store.Enqueue(ctx, "s1", "pending", &request, json.RawMessage(`{}`)); err != nil {
		t.Fatal(err)
	}
	entered, release, directed := make(chan struct{}), make(chan struct{}), make(chan struct{})
	var once sync.Once
	d.history = func(ctx context.Context, sid string) (sessions.History, error) {
		if sid == "s1" {
			once.Do(func() { close(entered) })
			select {
			case <-release:
			case <-ctx.Done():
				return sessions.History{}, ctx.Err()
			}
		}
		if sid == "s2" {
			close(directed)
		}
		return sessions.History{}, nil
	}
	done := make(chan error, 1)
	go func() { done <- d.run(ctx) }()
	select {
	case <-entered:
	case <-ctx.Done():
		t.Fatal("scan did not start")
	}
	if err := d.queue.Client.Publish(ctx, "runner:queue-pending", "s2").Err(); err != nil {
		t.Fatal(err)
	}
	select {
	case <-directed:
	case <-ctx.Done():
		t.Error("notification waited behind global scan")
	}
	// Cancel only after observing directed delivery, so success and cancellation
	// cannot both be ready when the assertion selects its result.
	cancel()
	close(release)
	<-done
}

func TestBusyRejectedAttemptOnlyRetriesProvenUnconsumedRequest(t *testing.T) {
	for _, scenario := range []string{"unconsumed", "consumed", "started", "unknown-reason", "incomplete-evidence"} {
		t.Run(scenario, func(t *testing.T) {
			d, writes := dispatchFixture(t)
			ctx := context.Background()
			writer, err := writes.Open(ctx, "s1")
			if err != nil {
				t.Fatal(err)
			}
			if _, err = writer.Append(ctx, sessions.Entry{Kind: "session_header", ID: "s1"}); err != nil {
				t.Fatal(err)
			}
			if err = writer.Close(); err != nil {
				t.Fatal(err)
			}
			d.business.controlHistory = func(_ context.Context, _ string, h sessions.History) (runnerControlState, error) {
				return runnerControlState{Status: "created", Source: "runner", AdmissionLogSeq: sessions.AdmissionLogSeq(h)}, nil
			}
			request := "frozen-request"
			payload := json.RawMessage(`{"options":{"received_at":"2026-11-12T12:00:00Z","time_zone":"Asia/Shanghai","model":"frozen-model","thinking_override":false,"reasoning_level":"high"}}`)
			snapshot, err := d.business.store.Enqueue(ctx, "s1", "frozen input", &request, payload)
			if err != nil {
				t.Fatal(err)
			}
			var originalPayload string
			if err = d.business.store.DB.QueryRow(`SELECT payload FROM prepared_chat_requests WHERE client_request_id=?`, request).Scan(&originalPayload); err != nil {
				t.Fatal(err)
			}
			if err = d.scan(ctx); err != nil {
				t.Fatal(err)
			}
			runs := pendingQueueRuns(t, d.queue)
			if len(runs) != 1 {
				t.Fatalf("initial runs=%d", len(runs))
			}
			first := runs[0]
			writer, err = writes.Open(ctx, "s1")
			if err != nil {
				t.Fatal(err)
			}
			start, _ := sessions.RunStartEntry("maintenance", json.RawMessage(`{"start_reason":"manual-compaction"}`))
			start.Extra["economical_compaction"] = json.RawMessage(`true`)
			end, _ := sessions.RunEndEntry("maintenance", sessions.RunOutcome{Status: "completed", FinishReason: "compaction_skipped", CompactionRun: true})
			if _, err = writer.AppendBatch(ctx, []sessions.Entry{start, end}); err != nil {
				t.Fatal(err)
			}
			if scenario == "started" {
				entry, _ := sessions.RunStartEntry(first.RunID, json.RawMessage(`{}`))
				if _, err = writer.Append(ctx, entry); err != nil {
					t.Fatal(err)
				}
			}
			if scenario == "consumed" {
				entry := sessions.Entry{Kind: "message", ID: "actual-user", Message: json.RawMessage(`{"role":"user","content":"frozen input"}`), Extra: map[string]json.RawMessage{"client_request_id": json.RawMessage(`"` + request + `"`), "input_run_id": json.RawMessage(`"` + first.RunID + `"`)}}
				if _, err = writer.Append(ctx, entry); err != nil {
					t.Fatal(err)
				}
			}
			reason := `"busy"`
			if scenario == "unknown-reason" {
				reason = `"unknown"`
			}
			rejected := sessions.Entry{Kind: "run_rejected", Extra: map[string]json.RawMessage{"run_id": json.RawMessage(`"` + first.RunID + `"`), "reason": json.RawMessage(reason)}}
			if _, err = writer.Append(ctx, rejected); err != nil {
				t.Fatal(err)
			}
			if err = writer.Close(); err != nil {
				t.Fatal(err)
			}
			if scenario == "incomplete-evidence" {
				f, err := os.OpenFile(filepath.Join(writes.Workspace, "s1", ".blade", "history", "session.jsonl"), os.O_APPEND|os.O_WRONLY, 0600)
				if err != nil {
					t.Fatal(err)
				}
				_, err = f.WriteString(`{"kind":"message"`)
				f.Close()
				if err != nil {
					t.Fatal(err)
				}
			}
			if err = d.scan(ctx); err != nil {
				t.Fatal(err)
			}
			runs = pendingQueueRuns(t, d.queue)
			if scenario != "unconsumed" {
				if len(runs) != 1 {
					t.Fatalf("unsafe automatic retry for %s: %d runs", scenario, len(runs))
				}
				return
			}
			state, err := d.business.store.State(ctx, "s1")
			if err != nil {
				t.Fatal(err)
			}
			item, err := d.business.store.Item(ctx, "s1", snapshot.Items[0].ID)
			if err != nil {
				t.Fatal(err)
			}
			if state.Paused || len(runs) != 2 || item.ExecutionID == nil || *item.ExecutionID == first.RunID {
				t.Fatalf("busy input did not get a fresh admission: paused=%v runs=%d item=%+v", state.Paused, len(runs), item)
			}
			next := runs[1]
			a, _ := json.Marshal(first.Input)
			b, _ := json.Marshal(next.Input)
			if string(a) != string(b) || next.Input.ClientRequestID != request || next.Input.CommandID != first.Input.CommandID {
				t.Fatal("retry changed frozen input/request")
			}
			var stored string
			if err = d.business.store.DB.QueryRow(`SELECT payload FROM prepared_chat_requests WHERE client_request_id=?`, request).Scan(&stored); err != nil {
				t.Fatal(err)
			}
			if stored != originalPayload {
				t.Fatalf("frozen options changed: %s", stored)
			}
			history, err := d.history(ctx, "s1")
			if err != nil {
				t.Fatal(err)
			}
			if next.ExpectedAdmissionLogSeq == nil || *next.ExpectedAdmissionLogSeq != sessions.AdmissionLogSeq(history) || *next.ExpectedAdmissionLogSeq == *first.ExpectedAdmissionLogSeq {
				t.Fatal("retry bypassed fresh admission boundary")
			}
		})
	}
}

func TestQueueDispatchSettlesPreparationRejectionWithoutResubmitting(t *testing.T) {
	d, writes := dispatchFixture(t)
	ctx := context.Background()
	if err := d.queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	writer, err := writes.Open(ctx, "s1")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := writer.Append(ctx, sessions.Entry{Kind: "session_header", ID: "s1"}); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	request := "request-preparation-failed"
	snapshot, err := d.business.store.Enqueue(ctx, "s1", "run once", &request, json.RawMessage(`{}`))
	if err != nil {
		t.Fatal(err)
	}
	if err := d.scan(ctx); err != nil {
		t.Fatal(err)
	}
	claims, err := d.queue.ClaimNew(ctx, "runner", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claim: %+v %v", claims, err)
	}
	if err := d.queue.FailClaim(ctx, writes.Workspace, claims[0], "context-read-failed", "无法读取本轮指令"); err != nil {
		t.Fatal(err)
	}
	if err := d.scan(ctx); err != nil {
		t.Fatal(err)
	}
	item, err := d.business.store.Item(ctx, "s1", snapshot.Items[0].ID)
	if err != nil || item.Status != chatqueue.Consumed || len(pendingQueueRuns(t, d.queue)) != 0 {
		t.Fatalf("rejected request was not settled: %+v %v", item, err)
	}
}
