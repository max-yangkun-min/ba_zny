package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
	"github.com/blade-hq/blade-agent/ba/internal/socketiogateway"
	"github.com/gorilla/websocket"
	"github.com/redis/go-redis/v9"
)

func chatRuntimeFixture(t *testing.T) (*chatRuntime, *queueDispatcher) {
	t.Helper()
	d, _ := dispatchFixture(t)

	d.business.access = func(context.Context, string, string) (string, error) { return "owner", nil }
	c := &chatRuntime{business: d.business, queue: d.queue, key: d.key, history: d.history}
	c.prepare = func(_ context.Context, in, out any) error {
		lookup := in.(map[string]any)
		var payload map[string]any
		if err := json.Unmarshal(lookup["payload"].(json.RawMessage), &payload); err != nil {
			return err
		}
		raw, err := json.Marshal(map[string]any{"input": map[string]any{"message": payload["message"], "client_request_id": payload["client_request_id"], "refs": payload["refs"]}, "runtime_env": map[string]string{"PRIVATE_ENV": "secret"}, "registry_token": "registry-secret", "askuser_answer": payload["askuser_answer"]})
		if err != nil {
			return err
		}
		return json.Unmarshal(raw, out)
	}
	return c, d
}

func TestGoChatSendCarriesRichInputAndEncryptedSecrets(t *testing.T) {
	c, d := chatRuntimeFixture(t)
	ctx := context.Background()
	payload := map[string]any{"session_id": "s1", "client_request_id": "client-1", "message": []any{map[string]any{"type": "text", "text": "hi"}, map[string]any{"type": "image_url", "image_url": map[string]string{"url": "data:image/png;base64,AAAA"}}}, "refs": []any{}}
	value, err := c.handlers()["chat:send"](ctx, socketiogateway.Identity{UserID: "u"}, []any{payload})
	if err != nil {
		t.Fatal(err)
	}
	value, err = value.(socketiogateway.PendingBusiness).Wait()
	if err != nil || value.(map[string]any)["status"] != "accepted" {
		t.Fatalf("send: %+v %v", value, err)
	}
	runs := pendingQueueRuns(t, d.queue)
	if len(runs) != 1 {
		t.Fatalf("no run: %+v", runs)
	}
	if runs[0].Input.ClientRequestID != "client-1" || string(runs[0].Input.Refs) != "[]" || !strings.Contains(string(runs[0].Input.Message), "image_url") {
		t.Fatalf("input selection lost: %+v", runs[0].Input)
	}
	secrets, err := serviceauth.DecryptRuntimeSecrets(d.key, "s1", runs[0].RunID, runs[0].RuntimeEnv)
	if err != nil || secrets.RegistryToken != "registry-secret" || secrets.RuntimeEnv["PRIVATE_ENV"] != "secret" {
		t.Fatalf("secrets not encrypted: %+v %v", secrets, err)
	}

}

func TestGoTargetedStopDoesNotPauseOrStopTheNextRun(t *testing.T) {
	c, d := chatRuntimeFixture(t)
	ctx := context.Background()
	c.business.control = func(context.Context, string) (runnerControlState, error) {
		return runnerControlState{Status: "running", RunID: "new-run", Source: "runner"}, nil
	}
	if _, err := c.business.store.Enqueue(ctx, "s1", "waiting", nil, nil); err != nil {
		t.Fatal(err)
	}
	invalid, err := c.handlers()["chat:send"](ctx, socketiogateway.Identity{UserID: "u"}, []any{map[string]any{"session_id": "s1", "message": "must not enqueue", "queue_when_running": true, "mode": "bogus"}})
	if err != nil {
		t.Fatal(err)
	}
	invalid, err = invalid.(socketiogateway.PendingBusiness).Wait()
	if err != nil || invalid.(map[string]any)["status"] != "error" {
		t.Fatalf("busy send skipped its input contract: %+v %v", invalid, err)
	}
	before, err := c.business.store.Snapshot(ctx, "s1")
	if err != nil || len(before.Items) != 1 {
		t.Fatalf("invalid input was persisted: %+v %v", before, err)
	}
	contextPath := filepath.Join(c.business.workspace, ".resource-meta", "s1", "channel-context", contextRequestName("raw-queued"))
	if err := os.MkdirAll(filepath.Dir(contextPath), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(contextPath, []byte(`{"context":{"channel":"external"}}`), 0600); err != nil {
		t.Fatal(err)
	}
	value, err := c.handlers()["chat:send"](ctx, socketiogateway.Identity{UserID: "u", AccessHost: json.RawMessage(`{"scheme":"https","host":"new.example","port":null}`)}, []any{map[string]any{"session_id": "s1", "message": "queue me", "client_request_id": "raw-queued", "queue_when_running": true, "context_attachments": []any{}, "refs": []any{}, "topic_asset_refs": []any{}}})
	if err != nil {
		t.Fatal(err)
	}
	value, err = value.(socketiogateway.PendingBusiness).Wait()
	if err != nil {
		t.Fatal(err)
	}
	origin, err := os.ReadFile(filepath.Join(c.business.workspace, ".resource-meta", "s1", "access-host.json"))
	if err != nil || !strings.Contains(string(origin), "new.example") {
		t.Fatalf("queued input retained old origin: %s %v", origin, err)
	}
	saved, err := os.ReadFile(contextPath)
	if err != nil || !strings.Contains(string(saved), `"queued":true`) {
		t.Fatalf("queued raw input lost its channel context: %s %v", saved, err)
	}
	ack := value.(map[string]any)
	if ack["status"] != "queued" || ack["session_id"] != "s1" || ack["items"] == nil || ack["running"] != true {
		t.Fatalf("SDK queue ACK malformed: %+v", ack)
	}
	if _, err := c.stop(ctx, "s1", "old-run"); err != nil {
		t.Fatal(err)
	}
	snapshot, err := c.business.store.Snapshot(ctx, "s1")
	if err != nil || snapshot.Paused {
		t.Fatalf("old stop paused next input: %+v %v", snapshot, err)
	}
	commands, err := d.queue.Client.XRange(ctx, "sess:{s1}:cmd", "-", "+").Result()
	if err != nil || len(commands) != 1 {
		t.Fatal(err)
	}
	var cmd runner.Command
	json.Unmarshal([]byte(commands[0].Values["payload"].(string)), &cmd)
	if !strings.Contains(string(cmd.Payload), "old-run") || strings.Contains(string(cmd.Payload), "new-run") {
		t.Fatalf("stop changed target: %+v", cmd)
	}
	if _, err = c.stop(ctx, "s1", ""); err != nil {
		t.Fatal(err)
	}
	snapshot, err = c.business.store.Snapshot(ctx, "s1")
	if err != nil || snapshot.Paused {
		t.Fatalf("normal stop paused pending input: %+v %v", snapshot, err)
	}
}

func TestGoChatPreparationCanBeStoppedOnTheSamePublicSocket(t *testing.T) {
	c, d := chatRuntimeFixture(t)
	ctx := context.Background()
	contextRoot := filepath.Join(c.business.workspace, ".resource-meta", "s1", "channel-context")
	if err := os.MkdirAll(contextRoot, 0700); err != nil {
		t.Fatal(err)
	}
	contextPath := filepath.Join(contextRoot, contextRequestName("cancel-request"))
	if err := os.WriteFile(contextPath, []byte(`{"context":{"channel":"test"}}`), 0600); err != nil {
		t.Fatal(err)
	}
	entered := make(chan struct{})
	c.prepare = func(ctx context.Context, _, _ any) error { close(entered); <-ctx.Done(); return ctx.Err() }
	worker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/internal/socket/connect" {
			json.NewEncoder(w).Encode(map[string]any{"generation": "fixture", "session": map[string]any{"user_id": "u"}})
			return
		}
		if r.URL.Path != "/api/internal/socket/call" && r.URL.Path != "/api/internal/socket/heartbeat" {
			t.Errorf("Go chat reached Python: %s", r.URL.Path)
		}
		json.NewEncoder(w).Encode(map[string]any{})
	}))
	defer worker.Close()
	options := redis.Options{Addr: d.queue.Client.(*redis.Client).Options().Addr}
	gateway, err := socketiogateway.New(ctx, &options, []string{worker.URL}, nil, func(context.Context, *http.Request) (socketiogateway.Identity, error) {
		return socketiogateway.Identity{UserID: "u"}, nil
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer gateway.Close()
	gateway.ConfigureBusiness(c.handlers())
	gateway.ConfigureSession(nil, nil, &options)
	server := httptest.NewServer(gateway.Handler())
	defer server.Close()
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http")+"/socket.io/?EIO=4&transport=websocket", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	conn.ReadMessage()
	conn.WriteMessage(websocket.TextMessage, []byte(`40{}`))
	conn.ReadMessage()
	if err = conn.WriteMessage(websocket.TextMessage, []byte(`421["chat:send",{"session_id":"s1","message":"prepare slowly","client_request_id":"cancel-request"}]`)); err != nil {
		t.Fatal(err)
	}
	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		t.Fatal("preparation not started")
	}
	if err = conn.WriteMessage(websocket.TextMessage, []byte(`422["chat:stop",{"session_id":"s1"}]`)); err != nil {
		t.Fatal(err)
	}
	responses := map[string]string{}
	for len(responses) < 2 {
		_, frame, err := conn.ReadMessage()
		if err != nil {
			t.Fatal(err)
		}
		if strings.HasPrefix(string(frame), "431[") {
			responses["send"] = string(frame)
		} else if strings.HasPrefix(string(frame), "432[") {
			responses["stop"] = string(frame)
		} else {
			t.Fatalf("unexpected frame: %s", frame)
		}
	}
	if !strings.Contains(responses["send"], "cancelled") || !strings.Contains(responses["stop"], "idle") {
		t.Fatalf("stop could not interrupt preparation: %+v", responses)
	}
	if _, err := os.Stat(contextPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("cancelled preparation retained context: %v", err)
	}
	if len(pendingQueueRuns(t, d.queue)) != 0 {
		t.Fatal("cancelled preparation submitted a run")
	}
}

func TestGoRawSendAdmissionFailureReportsItsRequestWithoutPythonObserver(t *testing.T) {
	c, d := chatRuntimeFixture(t)
	ctx := context.Background()
	for _, request := range []string{"raw-one", "raw-two"} {
		value, err := c.handlers()["chat:send"](ctx, socketiogateway.Identity{UserID: "u", SocketID: "socket-" + request}, []any{map[string]any{"session_id": "s1", "message": request, "client_request_id": request}})
		if err != nil {
			t.Fatal(err)
		}
		if _, err = value.(socketiogateway.PendingBusiness).Wait(); err != nil {
			t.Fatal(err)
		}
	}
	if err := d.queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	claims, err := d.queue.ClaimNew(ctx, "fixture", 2)
	if err != nil || len(claims) != 2 {
		t.Fatalf("claims %+v %v", claims, err)
	}
	model := &queueDispatchModel{}
	engine := loop.Engine{Redis: d.queue, Workspace: c.business.workspace, RunnerID: "fixture", ServiceKey: d.key, UserLimit: 2, Model: model, Server: replayPublicServer{}, NewTools: func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (loop.Tool, error) {
		return replayPublicTools{}, nil
	}}
	for _, claim := range claims {
		if err := engine.Run(ctx, claim); err != nil {
			t.Fatal(err)
		}
	}
	errorsFor := []string{}
	consumer := WithRunnerQueueSettlement(NewRunnerConsumer(c.business.store.DB, c.business.workspace, false), func(_ context.Context, event, room string, value any) error {
		if event == "system:error" {
			payload := value.(map[string]any)
			if room != "socket-raw-two" || payload["chat_run_id"] != claims[1].Request.RunID {
				t.Fatalf("wrong rejection scope: %+v", payload)
			}
			errorsFor = append(errorsFor, payload["client_request_id"].(string))
		}
		return nil
	})
	if err := consumer.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	if err := consumer.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	if len(errorsFor) != 1 || errorsFor[0] != "raw-two" || model.calls != 1 {
		t.Fatalf("rejection missing or duplicated: %+v model=%d", errorsFor, model.calls)
	}
	var status string
	if err := c.business.store.DB.QueryRow(`SELECT status FROM sessions WHERE id='s1'`).Scan(&status); err != nil || status != "completed" {
		t.Fatalf("rejected send changed accepted run: %s %v", status, err)
	}
}

type answerResumeSubmissionGate struct {
	answerDeliveryFailure
	started chan struct{}
}

func (g *answerResumeSubmissionGate) ProcessHook(next redis.ProcessHook) redis.ProcessHook {
	return func(ctx context.Context, cmd redis.Cmder) error {
		if cmd.Name() == "eval" || cmd.Name() == "evalsha" {
			for _, arg := range cmd.Args() {
				if arg == "runs:pending" {
					close(g.started)
					<-ctx.Done()
					return ctx.Err()
				}
			}
		}
		return next(ctx, cmd)
	}
}

func TestGoAnswerRetryUsesDurableRunIdentity(t *testing.T) {
	for _, stopRetry := range []bool{false, true} {
		name := "retry"
		if stopRetry {
			name = "stop-retry"
		}
		t.Run(name, func(t *testing.T) {
			c, d := chatRuntimeFixture(t)
			ctx := context.Background()
			writer, err := (runner.HistoryWrites{Workspace: c.business.workspace, Queue: c.queue}).Open(ctx, "s1")
			if err != nil {
				t.Fatal(err)
			}
			start, _ := sessions.RunStartEntry("question-run", json.RawMessage(`{"branch_tip":""}`))
			end, _ := sessions.RunEndEntry("question-run", sessions.RunOutcome{Status: "waiting_for_input", PauseToolData: json.RawMessage(`{"name":"builtin:AskUserQuestion","tool_call_id":"q1"}`)})
			question := sessions.Entry{Kind: "message", ID: "question", LoopName: "root", Message: json.RawMessage(`{"role":"assistant","content":"ask","tool_calls":[{"id":"q1","function":{"name":"AskUserQuestion","arguments":"{}"}}]}`)}
			for _, entry := range []sessions.Entry{start, question, end} {
				if _, err = writer.Append(ctx, entry); err != nil {
					t.Fatal(err)
				}
			}
			if err = writer.Close(); err != nil {
				t.Fatal(err)
			}
			failure := &answerDeliveryFailure{fail: true}
			client := c.queue.Client.(*redis.Client)
			client.AddHook(failure)
			send := func() (socketiogateway.PendingBusiness, error) {
				value, err := c.handlers()["chat:send"](ctx, socketiogateway.Identity{UserID: "u"}, []any{map[string]any{"session_id": "s1", "message": "A", "client_request_id": "answer-retry", "askuser_answer": map[string]any{"tool_call_id": "q1", "answer": "A"}}})
				if err != nil {
					return socketiogateway.PendingBusiness{}, err
				}
				return value.(socketiogateway.PendingBusiness), nil
			}
			first, err := send()
			if err != nil {
				t.Fatal(err)
			}
			if _, err = first.Wait(); err == nil {
				t.Fatal("expected Redis failure after durable answer")
			}
			history, err := sessions.ReadRootHistoryAt(c.business.workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			var original, answerTip string
			var seq uint64
			for _, entry := range history.Entries {
				if entry.Kind == "ask_user_answer" {
					json.Unmarshal(entry.Extra["run_id"], &original)
					answerTip, seq = entry.ID, entry.LogSeq
				}
			}
			if original == "" {
				t.Fatal("answer was not persisted")
			}
			failure.fail = false
			var gate *answerResumeSubmissionGate
			if stopRetry {
				gate = &answerResumeSubmissionGate{started: make(chan struct{})}
				client.AddHook(gate)
			}
			retry, err := send()
			if err != nil {
				t.Fatal(err)
			}
			if stopRetry {
				result := make(chan error, 1)
				go func() { _, err := retry.Wait(); result <- err }()
				select {
				case <-gate.started:
				case <-time.After(time.Second):
					t.Fatal("retry never reached publication")
				}
				if _, err = c.stop(ctx, "s1", original); err != nil {
					t.Fatal(err)
				}
				select {
				case err = <-result:
					if !errors.Is(err, context.Canceled) {
						t.Fatalf("retry not cancelled: %v", err)
					}
				case <-time.After(time.Second):
					t.Fatal("stop did not find retried preparation")
				}
				commands, err := d.queue.Client.XRange(ctx, "sess:{s1}:cmd", "-", "+").Result()
				if err != nil || len(commands) != 1 || !strings.Contains(commands[0].Values["payload"].(string), original) {
					t.Fatalf("stop did not target durable ID: %+v %v", commands, err)
				}
			} else {
				value, err := retry.Wait()
				if err != nil || value.(map[string]any)["chat_run_id"] != original {
					t.Fatalf("answer retry replaced ID: %+v %v", value, err)
				}
				runs := pendingQueueRuns(t, d.queue)
				if len(runs) != 1 || runs[0].RunID != original || runs[0].Input.BranchTip != answerTip || *runs[0].ExpectedAdmissionLogSeq != seq {
					t.Fatalf("resume did not use durable answer: %+v", runs)
				}
			}
			history, err = sessions.ReadRootHistoryAt(c.business.workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			count := 0
			for _, entry := range history.Entries {
				if entry.Kind == "ask_user_answer" {
					count++
				}
			}
			if count != 1 {
				t.Fatalf("duplicate answers: %d", count)
			}
			c.mu.Lock()
			defer c.mu.Unlock()
			if len(c.preparing) != 0 {
				t.Fatal("answer preparation leaked after retry")
			}
		})
	}
}

func TestGoDefaultSendSteersRunningSession(t *testing.T) {
	for _, input := range []struct {
		name    string
		message any
	}{
		{"string", "change direction"},
		{"text-parts", []any{map[string]any{"type": "text", "text": "change "}, map[string]any{"type": "text", "text": "direction"}}},
	} {
		t.Run(input.name, func(t *testing.T) {
			c, _ := chatRuntimeFixture(t)
			c.business.control = func(context.Context, string) (runnerControlState, error) {
				return runnerControlState{Source: "runner", RunID: "active", Status: "running"}, nil
			}
			c.business.reconcile = func(context.Context, string) error { return nil }
			var commands []runner.Command
			c.business.command = func(_ context.Context, _ string, command runner.Command) error {
				commands = append(commands, command)
				return nil
			}
			value, err := c.handlers()["chat:send"](context.Background(), socketiogateway.Identity{UserID: "u"}, []any{map[string]any{"session_id": "s1", "client_request_id": "steer-request", "message": input.message}})
			if err != nil {
				t.Fatal(err)
			}
			ack, err := value.(socketiogateway.PendingBusiness).Wait()
			if err != nil || ack.(map[string]any)["status"] != "accepted" {
				t.Fatalf("ack=%v err=%v", ack, err)
			}
			if len(commands) != 1 || commands[0].Kind != "AppendInput" {
				t.Fatalf("commands=%+v", commands)
			}
			var payload map[string]string
			if err := json.Unmarshal(commands[0].Payload, &payload); err != nil {
				t.Fatal(err)
			}
			if payload["run_id"] != "active" || payload["client_request_id"] != "steer-request" || payload["message"] != "change direction" {
				t.Fatalf("payload=%v", payload)
			}
		})
	}
}

func TestSteeringTextPartsDoNotDropImages(t *testing.T) {
	payload := map[string]json.RawMessage{"message": json.RawMessage(`[{"type":"text","text":"change direction"},{"type":"image_url","image_url":{"url":"data:image/png;base64,AAAA"}}]`)}
	if _, ok := plainChatInput(payload); ok {
		t.Fatal("mixed content entered the text-only steering path")
	}
}

func TestGoAnswerRejectionIsDefiniteAndDoesNotLogInput(t *testing.T) {
	c, d := chatRuntimeFixture(t)
	var output bytes.Buffer
	previous := log.Writer()
	log.SetOutput(&output)
	defer log.SetOutput(previous)
	value, err := c.handlers()["chat:send"](context.Background(), socketiogateway.Identity{UserID: "u", Token: "private-token"}, []any{map[string]any{
		"session_id": "s1", "message": "private-answer", "client_request_id": "private-request",
		"askuser_answer": map[string]any{"tool_call_id": "private-question", "answer": "private-answer"},
	}})
	if err != nil {
		t.Fatal(err)
	}
	value, err = value.(socketiogateway.PendingBusiness).Wait()
	if err != nil {
		t.Fatal(err)
	}
	ack := value.(map[string]any)
	if ack["status"] != "error" || ack["code"] != "no_pending_question" || ack["ok"] != false {
		t.Fatalf("expected definite rejection: %+v", ack)
	}
	if !strings.Contains(output.String(), `kind="no_pending_question"`) || strings.Contains(output.String(), "private-") {
		t.Fatalf("unsafe or unclassified log: %s", output.String())
	}
	history, err := sessions.ReadRootHistoryAt(c.business.workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range history.Entries {
		if entry.Kind == "ask_user_answer" {
			t.Fatal("rejected answer was written")
		}
	}
	if len(pendingQueueRuns(t, d.queue)) != 0 {
		t.Fatal("rejected answer submitted a run")
	}
}

func TestLegacyChatSendSkipsExpiredChildQuestion(t *testing.T) {
	c, d := chatRuntimeFixture(t)
	ctx := t.Context()
	appendSubagentFixtureHistory(t, ctx, c.business.workspace, "s1",
		sessions.Entry{Kind: "session_header", ID: "s1"},
		sessions.Entry{Kind: "run_start", Extra: map[string]json.RawMessage{"run_id": json.RawMessage(`"old-run"`)}},
		sessions.Entry{Kind: "message", ID: "request", LoopName: "root", Message: json.RawMessage(`{"role":"user","content":"original"}`)},
		sessions.Entry{Kind: "message", ID: "fork", ParentID: "request", LoopName: "root", Message: json.RawMessage(`{"role":"assistant","tool_calls":[{"id":"fork-call","function":{"name":"Agent","arguments":"{}"}}]}`)},
		sessions.Entry{Kind: "child_pause", ID: "old-question", ParentID: "fork", LoopName: "root", Extra: map[string]json.RawMessage{"data": json.RawMessage(`{"child_loop_name":"agent:old","child_pause_tool_call_id":"q","parent_fork_tool_call_id":"fork-call","pause_tool_data":{"name":"AskUserQuestion","tool_call_id":"q","source_loop":{"name":"agent:old"}}}`)}},
		sessions.Entry{Kind: "run_end", Extra: map[string]json.RawMessage{"run_id": json.RawMessage(`"old-run"`), "status": json.RawMessage(`"waiting_for_input"`)}},
	)
	history, err := sessions.ReadRootMetadataAt(c.business.workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	pending := sessions.PendingQuestions(history)
	if len(pending) != 1 || !pending[0].Legacy || len(sessions.ActiveQuestions(history)) != 0 {
		t.Fatalf("did not exercise an expired child question: %+v", pending)
	}
	value, err := c.handlers()["chat:send"](ctx, socketiogateway.Identity{UserID: "u"}, []any{map[string]any{
		"session_id": "s1", "message": "new request", "client_request_id": "fresh-input",
	}})
	if err != nil {
		t.Fatal(err)
	}
	value, err = value.(socketiogateway.PendingBusiness).Wait()
	if err != nil || value.(map[string]any)["status"] != "accepted" {
		t.Fatalf("legacy send: %+v %v", value, err)
	}
	if runs := pendingQueueRuns(t, d.queue); len(runs) != 1 || string(runs[0].Input.Message) != `"new request"` {
		t.Fatalf("plain input did not start its own run: %+v", runs)
	}
}
