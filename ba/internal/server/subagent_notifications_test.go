package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/consumer"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/socketiogateway"
)

func subagentQueueFixture(t *testing.T, pg bool) (*queueDispatcher, consumer.Consumer) {
	t.Helper()
	c, writes := finalizationFixtureDB(t, pg)
	for _, query := range []string{
		"ALTER TABLE sessions ADD COLUMN replay_state TEXT",
		"ALTER TABLE sessions ADD COLUMN parent_session_id TEXT",
		"ALTER TABLE sessions ADD COLUMN subagent_name TEXT",
		"ALTER TABLE sessions ADD COLUMN subagent_readonly BOOLEAN DEFAULT FALSE",
		"INSERT INTO sessions(id,user_id,status,updated_at) VALUES ('parent','u','created','')",
		"UPDATE sessions SET parent_session_id='parent',subagent_name='/root/one',subagent_readonly=TRUE WHERE id='s1'",
	} {
		if _, err := c.DB.Exec(query); err != nil {
			t.Fatal(err)
		}
	}
	for _, subdir := range []string{".blade/history", "workspace"} {
		if err := os.MkdirAll(filepath.Join(c.Workspace, "parent", subdir), 0700); err != nil {
			t.Fatal(err)
		}
	}
	createChatQueueTables(t, c.DB)
	wake := func(ctx context.Context, sid string) error {
		return writes.Queue.Client.Publish(ctx, "runner:queue-pending", sid).Err()
	}
	c = withSubagentNotifications(WithRunnerQueueSettlement(c), wake)
	store := chatqueue.Store{DB: c.DB, Postgres: pg}
	reader := sessions.NewReader(c.DB, sessions.SQLite)
	history := func(_ context.Context, sid string) (sessions.History, error) {
		return sessions.ReadRootMetadataAt(c.Workspace, sid)
	}
	business := queueBusiness{
		store: store, workspace: c.Workspace, reconcile: c.Consume, notify: wake,
		readonly: reader.SubagentReadonly,
		control: func(ctx context.Context, sid string) (runnerControlState, error) {
			return readRunnerControlState(ctx, c.Workspace, history, c.DB, pg, runnerStateRequest{SessionID: sid})
		},
		command: func(ctx context.Context, sid string, command runner.Command) error {
			_, err := writes.Queue.SendCommand(ctx, sid, command)
			return err
		},
	}
	d := &queueDispatcher{history: history, business: business, queue: writes.Queue, key: make([]byte, 32)}
	d.prepare = func(_ context.Context, in, out any) error {
		req := in.(map[string]any)
		opts := map[string]json.RawMessage{}
		_ = json.Unmarshal(req["options"].(json.RawMessage), &opts)
		raw, _ := json.Marshal(map[string]any{"input": map[string]any{
			"message": req["message"], "command_id": req["command_id"],
			"client_request_id": req["client_request_id"], "input_kind": opts["input_kind"],
		}})
		return json.Unmarshal(raw, out)
	}
	return d, c
}

type subagentModel func(context.Context, llm.Request) (llm.Message, error)

func (m subagentModel) Complete(ctx context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	return m(ctx, req)
}

type subagentAnswerServer struct {
	replayPublicServer
	q queueBusiness
}

func (s subagentAnswerServer) StageSteers(ctx context.Context, lookup serverapi.Lookup, runID string) error {
	return s.q.stageSteers(ctx, lookup.SessionID, runID)
}

func runSubagentQueueClaim(t *testing.T, ctx context.Context, d *queueDispatcher, model subagentModel) {
	t.Helper()
	if err := d.queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	claims, err := d.queue.ClaimNew(ctx, "subagent-test", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claims=%+v err=%v", claims, err)
	}
	engine := loop.Engine{
		Redis: d.queue, Workspace: d.business.workspace, RunnerID: "subagent-test", ServiceKey: d.key,
		UserLimit: 4, Model: model, Server: subagentAnswerServer{q: d.business},
		NewTools: func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (loop.Tool, error) {
			return replayPublicTools{}, nil
		},
	}
	if err := engine.Run(ctx, claims[0]); err != nil {
		t.Fatal(err)
	}
}

func appendSubagentFixtureHistory(t *testing.T, ctx context.Context, workspace, sid string, entries ...sessions.Entry) {
	t.Helper()
	writer, err := sessions.OpenWriter(workspace, sid, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	for _, entry := range entries {
		if _, err := writer.Append(ctx, entry); err != nil {
			t.Fatal(err)
		}
	}
}

func TestSubagentNoticeCursorAndModelInput(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(fmt.Sprintf("postgres=%t", pg), func(t *testing.T) {
			d, c := subagentQueueFixture(t, pg)
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			if err := d.business.enqueueSubagent(ctx, "s1", "task", "compute result", ""); err != nil {
				t.Fatal(err)
			}
			if err := d.dispatch(ctx, "s1"); err != nil {
				t.Fatal(err)
			}
			runSubagentQueueClaim(t, ctx, d, func(_ context.Context, request llm.Request) (llm.Message, error) {
				if !strings.Contains(fmt.Sprint(request.Messages), "compute result") {
					t.Errorf("child missed initial task: %+v", request.Messages)
				}
				return llm.Message{Role: "assistant", Content: "verified child result"}, nil
			})
			before, err := c.ReadProgress(ctx, "s1")
			if err != nil {
				t.Fatal(err)
			}
			crash := errors.New("failed before cursor commit")
			failed := c
			failed.ApplyBatchTx = func(context.Context, *sql.Tx, string, []sessions.Entry) error { return crash }
			if err := failed.Consume(ctx, "s1"); !errors.Is(err, crash) {
				t.Fatalf("expected transaction failure, got %v", err)
			}
			state, _ := d.business.store.Snapshot(ctx, "parent")
			progress, _ := c.ReadProgress(ctx, "s1")
			if len(state.Items) != 0 || progress != before {
				t.Fatalf("queue or cursor escaped failed transaction: %+v %d → %d", state, before, progress)
			}
			for range 2 {
				if err := c.Consume(ctx, "s1"); err != nil {
					t.Fatal(err)
				}
			}
			state, err = d.business.store.Snapshot(ctx, "parent")
			if err != nil || len(state.Items) != 1 || !strings.Contains(state.Items[0].Content, "verified child result") {
				t.Fatalf("notice missing or duplicated: %+v %v", state, err)
			}
			request := *state.Items[0].RequestID
			past, _ := sessions.RunEndEntry("past", sessions.RunOutcome{Status: "interrupted", FinishReason: "user_stop"})
			appendSubagentFixtureHistory(t, ctx, c.Workspace, "parent", past)
			if _, err := d.business.store.Pause(ctx, "parent", true, nil, false); err != nil {
				t.Fatal(err)
			}
			if err := d.dispatch(ctx, "parent"); err != nil || len(pendingQueueRuns(t, d.queue)) != 0 {
				t.Fatalf("paused parent unexpectedly woke: %v", err)
			}
			if _, err := d.business.store.Pause(ctx, "parent", false, nil, false); err != nil {
				t.Fatal(err)
			}
			if err := d.dispatch(ctx, "parent"); err != nil {
				t.Fatal(err)
			}
			runSubagentQueueClaim(t, ctx, d, func(_ context.Context, input llm.Request) (llm.Message, error) {
				if text := fmt.Sprint(input.Messages); !strings.Contains(text, "[系统触发]") || !strings.Contains(text, "verified child result") {
					t.Errorf("parent did not consume notice: %s", text)
				}
				return llm.Message{Role: "assistant", Content: "received"}, nil
			})
			if err := c.Consume(ctx, "parent"); err != nil {
				t.Fatal(err)
			}
			receipt, _ := d.business.store.Prepared(ctx, "parent", request)
			if receipt.QueueStatus != chatqueue.Consumed {
				t.Fatalf("notice wasn't settled: %+v", receipt)
			}
			history, _ := d.history(ctx, "parent")
			for _, entry := range history.Entries {
				if string(entry.Extra["event_id"]) != fmt.Sprintf("%q", request) {
					continue
				}
				wire, _ := json.Marshal(entry)
				var row map[string]any
				_ = json.Unmarshal(wire, &row)
				events := projections.EventsFromRecord(row)
				if len(events) != 1 || events[0].Type != "system:notification" {
					t.Fatalf("notice source absent from raw projection: %+v", events)
				}
				source, _ := events[0].Payload["metadata"].(map[string]any)
				if source["status"] != "completed" {
					t.Fatalf("run status missing from raw projection: %+v", source)
				}
				reducer := projections.NewHistoryReducer(projections.NewProjectionBuilder(nil, nil))
				if err := reducer.Append([]map[string]any{row}, nil); err != nil {
					t.Fatal(err)
				}
				turns := reducer.Turns()
				if len(turns) != 1 || turns[0].Role != projections.RoleSystem || len(turns[0].Blocks) != 1 {
					t.Fatalf("notice missing from history projection: %+v", turns)
				}
				content, _ := turns[0].Blocks[0].Content.(map[string]any)
				metadata, _ := content["metadata"].(map[string]any)
				if metadata["status"] != source["status"] {
					t.Fatalf("run status differs in history projection: %+v", metadata)
				}
				return
			}
			t.Fatal("notification ID absent from the durable input")
		})
	}
}

func TestSubagentSteersJoinNativeAnswer(t *testing.T) {
	for _, path := range []string{"socket", "rest"} {
		t.Run(path, func(t *testing.T) { testSubagentSteersJoinNativeAnswer(t, path) })
	}
}

func testSubagentSteersJoinNativeAnswer(t *testing.T, entrypoint string) {
	d, c := subagentQueueFixture(t, false)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	start, _ := sessions.RunStartEntry("old", json.RawMessage(`{"branch_tip":""}`))
	pause, _ := sessions.RunEndEntry("old", sessions.RunOutcome{Status: "waiting_for_input",
		PauseToolData: json.RawMessage(`{"name":"builtin:AskUserQuestion","tool_call_id":"q1"}`)})
	question := sessions.Entry{Kind: "message", ID: "question", LoopName: "root",
		Message: json.RawMessage(`{"role":"assistant","content":"","tool_calls":[{"id":"q1","function":{"name":"AskUserQuestion","arguments":"{}"}}]}`)}
	appendSubagentFixtureHistory(t, ctx, c.Workspace, "parent", start, question, pause)
	tx, err := c.DB.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	for i := range 3 {
		id := fmt.Sprintf("child-%d", i)
		if err := enqueueSubagentNotice(ctx, tx, d.business.store, "parent", id, id, "execution", "request", id+" finished", "completed", "completed"); err != nil {
			t.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if err := d.dispatch(ctx, "parent"); err != nil {
		t.Fatal(err)
	}
	if commands, err := d.queue.ReadCommandsAfter(ctx, "parent", "0"); err != nil || len(commands) != 0 || len(pendingQueueRuns(t, d.queue)) != 0 {
		t.Fatalf("notices interrupted the question: %+v %v", commands, err)
	}
	switch entrypoint {
	case "socket":
		runtime := &chatRuntime{business: d.business, queue: d.queue, key: d.key, history: d.history}
		runtime.prepare = func(_ context.Context, _, out any) error {
			return json.Unmarshal([]byte(`{"input":{"message":"selected option"}}`), out)
		}
		ack, err := runtime.send(ctx, socketiogateway.Identity{UserID: "u"}, "parent", "answer-run",
			json.RawMessage(`{"message":"selected option"}`), &preparingChat{})
		if err != nil || ack.(map[string]any)["status"] != "accepted" {
			t.Fatalf("socket answer failed: %+v %v", ack, err)
		}
	case "rest":
		mux := http.NewServeMux()
		RegisterRunnerHistoryHandlers(mux, runner.HistoryWrites{Workspace: c.Workspace, Queue: d.queue}, c, nil)
		res := httptest.NewRecorder()
		mux.ServeHTTP(res, httptest.NewRequest(http.MethodPost, "/api/internal/runner/answer",
			strings.NewReader(`{"session_id":"parent","user_id":"u","answer":{"tool_call_id":"q1","answer":"selected option"}}`)))
		if res.Code != http.StatusOK {
			t.Fatalf("REST answer preparation failed: %d %s", res.Code, res.Body.String())
		}
		var answer PreparedRunnerAnswer
		if err := json.Unmarshal(res.Body.Bytes(), &answer); err != nil {
			t.Fatal(err)
		}
		_, err = d.queue.SubmitRun(ctx, runner.RunRequest{
			SessionID: "parent", UserID: "u", RunID: answer.RunID, Kind: "start",
			ExpectedAdmissionLogSeq: &answer.AdmissionLogSeq,
			Input:                   &runner.ChatInput{Message: json.RawMessage(`"selected option"`), BranchTip: answer.BranchTip, StartReason: "ask-user-resume"},
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	runSubagentQueueClaim(t, ctx, d, func(_ context.Context, request llm.Request) (llm.Message, error) {
		text := fmt.Sprint(request.Messages)
		if !strings.Contains(text, "selected option") {
			t.Errorf("answer absent from first request: %s", text)
		}
		for i := range 3 {
			if strings.Count(text, fmt.Sprintf("child-%d finished", i)) != 1 {
				t.Errorf("steer missing or duplicated: %s", text)
			}
		}
		return llm.Message{Role: "assistant", Content: "acknowledged"}, nil
	})
	if err := c.Consume(ctx, "parent"); err != nil {
		t.Fatal(err)
	}
	snapshot, _ := d.business.store.Snapshot(ctx, "parent")
	if len(snapshot.Items) != 0 {
		t.Fatalf("steers not settled: %+v", snapshot)
	}
}

func TestSubagentPrepareRejectionHasNoExecution(t *testing.T) {
	d, c := subagentQueueFixture(t, false)
	ctx := context.Background()
	if err := d.business.enqueueSubagent(ctx, "s1", "bad-model", "compute result", ""); err != nil {
		t.Fatal(err)
	}
	d.prepare = func(context.Context, any, any) error {
		return &serverapi.StatusError{Code: 422, Body: `{"detail":"model unavailable"}`}
	}
	if err := d.dispatch(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	receipt, err := d.business.store.Prepared(ctx, "s1", "bad-model")
	if err != nil || receipt.QueueStatus != "cancelled" || receipt.ExecutionID != nil {
		t.Fatalf("deterministic rejection left a pending attempt: %+v %v", receipt, err)
	}
	notice, err := d.business.store.Prepared(ctx, "parent", "subagent-req-notify:s1:bad-model")
	if err != nil || notice.Status != "accepted" || !strings.Contains(string(notice.Message), "model unavailable") {
		t.Fatalf("missing request-bound notice: %+v %v", notice, err)
	}
	var options struct {
		Source sessions.InputSource `json:"input_source"`
	}
	if err := json.Unmarshal(notice.Options, &options); err != nil || options.Source.Status != "failed" {
		t.Fatalf("rejected request lacks a failed status: %s %v", notice.Options, err)
	}
	progress, _ := c.ReadProgress(ctx, "s1")
	if len(pendingQueueRuns(t, d.queue)) > 0 || progress != 0 {
		t.Fatalf("unexpected child execution evidence: %d", progress)
	}
}

func TestSubagentCancellationNoticeBeforeAdmission(t *testing.T) {
	d, _ := subagentQueueFixture(t, false)
	ctx := context.Background()
	if err := d.business.enqueueSubagent(ctx, "s1", "cancelled-task", "compute result", ""); err != nil {
		t.Fatal(err)
	}
	snapshot, err := d.business.store.Snapshot(ctx, "s1")
	if err != nil || len(snapshot.Items) != 1 {
		t.Fatalf("expected one pending request: %+v %v", snapshot, err)
	}
	if handled, err := d.business.settleUnstartedSubagent(ctx, snapshot.Items[0], "cancelled"); err != nil || !handled {
		t.Fatalf("cancellation did not settle: %t %v", handled, err)
	}
	notice, err := d.business.store.Prepared(ctx, "parent", "subagent-req-notify:s1:cancelled-task")
	if err != nil {
		t.Fatal(err)
	}
	var options struct {
		Source sessions.InputSource `json:"input_source"`
	}
	if err := json.Unmarshal(notice.Options, &options); err != nil || options.Source.Status != "cancelled" {
		t.Fatalf("unstarted request lacks a cancelled status: %s %v", notice.Options, err)
	}
}

func TestSubagentNoticeSteersRunningParent(t *testing.T) {
	d, c := subagentQueueFixture(t, false)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_, err := d.queue.SubmitRun(ctx, runner.RunRequest{
		SessionID: "parent", UserID: "u", RunID: "parent-run", Kind: "start",
		Input: &runner.ChatInput{Message: json.RawMessage(`"start parent"`)},
	})
	if err != nil {
		t.Fatal(err)
	}
	calls := 0
	runSubagentQueueClaim(t, ctx, d, func(work context.Context, req llm.Request) (llm.Message, error) {
		calls++
		if calls == 1 {
			// Publish through the same transaction and dispatcher used by
			// the child consumer while the parent's writer is held.
			tx, err := c.DB.BeginTx(ctx, nil)
			if err != nil {
				return llm.Message{}, err
			}
			defer tx.Rollback()
			if err := enqueueSubagentNotice(ctx, tx, d.business.store, "parent", "/root/child", "s1", "child-run", "task", "child finished", "completed", "completed"); err != nil {
				return llm.Message{}, err
			}
			if err := tx.Commit(); err != nil {
				return llm.Message{}, err
			}
			if err := d.dispatch(ctx, "parent"); err != nil {
				return llm.Message{}, err
			}
			<-work.Done()
			return llm.Message{}, work.Err()
		}
		if !strings.Contains(fmt.Sprint(req.Messages), "child finished") {
			t.Errorf("running parent did not receive the steer: %+v", req.Messages)
		}
		return llm.Message{Role: "assistant", Content: "received"}, nil
	})
	if calls != 2 {
		t.Fatalf("expected a steering retry, got %d model calls", calls)
	}
	if err := c.Consume(ctx, "parent"); err != nil {
		t.Fatal(err)
	}
	notice, err := d.business.store.Prepared(ctx, "parent", "subagent-notify:s1:child-run")
	if err != nil || notice.QueueStatus != chatqueue.Consumed || notice.ExecutionID == nil || *notice.ExecutionID != "parent-run" {
		t.Fatalf("notice did not stay bound to running parent: %+v %v", notice, err)
	}
}

type subagentMaintenanceFunc func(context.Context, any, any) error

func (f subagentMaintenanceFunc) SessionMaintenance(ctx context.Context, input any, output any) error {
	return f(ctx, input, output)
}

func TestSubagentDeletionWaitsForTheActiveWriter(t *testing.T) {
	d, c := subagentQueueFixture(t, false)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := d.business.enqueueSubagent(ctx, "s1", "task", "running task", ""); err != nil {
		t.Fatal(err)
	}
	if err := d.dispatch(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	writes := runner.HistoryWrites{Workspace: c.Workspace, Queue: d.queue}
	runtime := &chatRuntime{business: d.business, queue: d.queue}
	cleanup := subagentMaintenanceFunc(func(ctx context.Context, input any, output any) error {
		history, err := d.history(ctx, "s1")
		if err != nil {
			return err
		}
		control := sessions.ActiveBusinessRun(history)
		if control == nil || sessions.BusinessRunStatus(*control) != "interrupted" {
			return fmt.Errorf("cleanup raced the terminal event: %v", control)
		}
		idle, err := d.business.store.IdleAfterRun(ctx, "s1", "", "")
		if err != nil || !idle {
			return fmt.Errorf("cleanup raced input settlement: idle=%t err=%v", idle, err)
		}
		return json.Unmarshal([]byte(`{"deleted":true}`), output)
	})
	ready := make(chan struct{})
	finished := make(chan error, 1)
	go func() {
		select {
		case <-ctx.Done():
			finished <- ctx.Err()
		case <-ready:
			finished <- removeChildSession(ctx, sessions.Session{ID: "s1"}, runtime, writes, c, cleanup, nil)
		}
	}()
	runSubagentQueueClaim(t, ctx, d, func(work context.Context, _ llm.Request) (llm.Message, error) {
		close(ready)
		<-work.Done()
		return llm.Message{}, work.Err()
	})
	if err := <-finished; err != nil {
		t.Fatal(err)
	}
}
