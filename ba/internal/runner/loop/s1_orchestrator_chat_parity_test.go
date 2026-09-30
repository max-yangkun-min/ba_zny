package loop

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type s1ChatOutcomeModel struct {
	answer   llm.Message
	err      error
	observed chan context.Context
}

func (m s1ChatOutcomeModel) Complete(ctx context.Context, _ llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	if m.observed != nil {
		m.observed <- ctx
	}
	return m.answer, m.err
}
func s1ChatRecords(t *testing.T, workspace string) []sessions.Entry {
	t.Helper()
	rows, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	return rows
}
func s1ChatStatus(t *testing.T, rows []sessions.Entry) string {
	t.Helper()
	status := ""
	for _, row := range rows {
		if row.Kind == "run_end" {
			_ = json.Unmarshal(row.Extra["status"], &status)
		}
	}
	return status
}

// An empty model turn is a failed answer, rather than a successful blank bubble.
func TestS1EmptyOutputPersistsFailedAssistant(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	engine.Model = s1ChatOutcomeModel{answer: llm.Message{Role: "assistant"}}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "empty", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"hello"`)}})
	_ = engine.Run(context.Background(), claim)
	rows := s1ChatRecords(t, workspace)
	if status := s1ChatStatus(t, rows); status != "failed" {
		t.Fatalf("empty output status=%q", status)
	}
	found := false
	for _, row := range rows {
		var message map[string]any
		_ = json.Unmarshal(row.Message, &message)
		if message["role"] == "assistant" && message["_error"] == true {
			found = true
			if message["content"] != "" || message["_error_message"] == "" || message["_error_message"] == nil {
				t.Fatalf("failed answer=%v", message)
			}
		}
	}
	if !found {
		t.Fatal("missing current failed assistant")
	}
}

// A message-less retry must never attach its error to an older failed turn.
func TestS1ContinuationFailureCreatesOwnFailedAssistant(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	writer, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	_, err = writer.Append(context.Background(), sessions.Entry{Kind: "message", ID: "old-error", ParentID: "user-1", LoopName: "root", Message: json.RawMessage(`{"role":"assistant","content":"","_error":true,"_error_message":"old failure"}`)})
	if err != nil {
		t.Fatal(err)
	}
	if err = writer.Close(); err != nil {
		t.Fatal(err)
	}
	engine.Model = s1ChatOutcomeModel{err: errors.New("provider failed /tmp/private-key sk-test-secret")}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "retry", Kind: "start", Input: &runner.ChatInput{StartReason: "parent-continuation"}})
	if err = engine.Run(context.Background(), claim); err == nil {
		t.Fatal("provider failure succeeded")
	}
	rows := s1ChatRecords(t, workspace)
	if status := s1ChatStatus(t, rows); status != "failed" {
		t.Errorf("provider status=%q", status)
	}
	newFailure := false
	for _, row := range rows {
		if row.Kind == "run_end" {
			var runID string
			_ = json.Unmarshal(row.Extra["run_id"], &runID)
			if runID != "retry" {
				t.Fatalf("failure ended a different run: %q", runID)
			}
		}
		var message map[string]any
		_ = json.Unmarshal(row.Message, &message)
		if row.ID == "old-error" && message["_error_message"] != "old failure" {
			t.Fatalf("old error changed: %v", message)
		}
		if row.Kind == "turn_error" && strings.Contains(string(row.Extra["data"]), "old-error") {
			t.Fatal("annotated older failed turn")
		}
		if row.ID != "old-error" && message["role"] == "assistant" && message["_error"] == true {
			newFailure = true
			body, _ := json.Marshal(message)
			if strings.Contains(string(body), "sk-test-secret") || strings.Contains(string(body), "/tmp/private-key") {
				t.Fatalf("failure disclosed private details: %s", body)
			}
		}
	}
	if !newFailure {
		t.Fatal("retry failed without a new failed assistant")
	}
}

type s1HeldFinalSnapshot struct {
	fakeServer
	calls   int
	entered chan struct{}
	release chan struct{}
}

func (s *s1HeldFinalSnapshot) SnapshotSkillFiles(context.Context, serverapi.Lookup, *string) error {
	s.calls++
	if s.calls == 2 {
		close(s.entered)
		<-s.release
	}
	return nil
}

func TestS1StopDuringFinalSnapshotWaitsAndEndsInterrupted(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	service := engine.Server.(childServer)
	service.spec.FileCheckpointsEnabled = true
	held := &s1HeldFinalSnapshot{fakeServer: service.fakeServer, entered: make(chan struct{}), release: make(chan struct{})}
	engine.Server = held
	observed := make(chan context.Context, 1)
	engine.Model = s1ChatOutcomeModel{answer: llm.Message{Role: "assistant", Content: "done"}, observed: observed}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "snapshot-stop", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"hello"`)}})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	defer func() {
		select {
		case <-held.release:
		default:
			close(held.release)
		}
	}()
	finished := make(chan error, 1)
	go func() { finished <- engine.Run(ctx, claim) }()
	select {
	case <-held.entered:
	case <-ctx.Done():
		t.Fatal("final snapshot did not start")
	}
	modelContext := <-observed
	if _, err := queue.SendCommand(context.Background(), "s1", runner.Command{ID: "snapshot-stop-command", Kind: "StopRun", Payload: json.RawMessage(`{"run_id":"snapshot-stop"}`)}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-modelContext.Done():
	case <-ctx.Done():
		t.Fatal("StopRun did not cancel run during snapshot")
	}
	select {
	case err := <-finished:
		t.Fatalf("run released before final snapshot: %v", err)
	default:
	}
	if status := s1ChatStatus(t, s1ChatRecords(t, workspace)); status != "" {
		t.Fatalf("run_end preceded snapshot completion: %q", status)
	}
	close(held.release)
	select {
	case err := <-finished:
		if err != nil {
			t.Fatal(err)
		}
	case <-ctx.Done():
		t.Fatal("run did not end after snapshot")
	}
	if status := s1ChatStatus(t, s1ChatRecords(t, workspace)); status != "interrupted" {
		t.Fatalf("stopped snapshot run status=%q", status)
	}
}

func TestS1HeadlessTerminalErrorAndWhitespace(t *testing.T) {
	for _, tc := range []struct{ name, errMsg, status string }{
		{"error", "无法完成", "failed"}, {"whitespace", "\n", "completed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			engine, queue, workspace, _ := childRunFixture(t, false)
			service := engine.Server.(childServer)
			service.spec.Headless = true
			service.spec.ToolNames = map[string]string{"submit_result": "headless:submit_result"}
			engine.Server = service
			engine.Model = singleToolModel{toolName: "submit_result"}
			engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
				return resultTool{ToolResult{Output: `{"status":"submitted"}`, Terminal: map[string]any{"answer": 42, "err_msg": tc.errMsg}}}, nil
			}
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "headless", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"hello"`)}})
			if err := engine.Run(context.Background(), claim); err != nil {
				t.Fatal(err)
			}
			rows := s1ChatRecords(t, workspace)
			if status := s1ChatStatus(t, rows); status != tc.status {
				t.Fatalf("status=%q", status)
			}
			for _, row := range rows {
				if row.Kind == "run_end" {
					var payload map[string]any
					if err := json.Unmarshal(row.Extra["structured_result"], &payload); err != nil {
						t.Fatal(err)
					}
					if payload["answer"] != float64(42) || payload["err_msg"] != tc.errMsg || string(row.Extra["finish_reason"]) != `"terminal_tool"` {
						t.Fatalf("terminal=%v %s", payload, row.Extra["finish_reason"])
					}
				}
			}
		})
	}
}

func TestS1HeadlessMissingSubmitKeepsTextResult(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	service := engine.Server.(childServer)
	service.spec.Headless, service.spec.MaxTurns = true, 1
	engine.Server = service
	engine.Model = s1ChatOutcomeModel{answer: llm.Message{Role: "assistant", Content: "普通文本"}}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "missing-submit", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"hello"`)}})
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	rows := s1ChatRecords(t, workspace)
	if status := s1ChatStatus(t, rows); status != "failed" {
		t.Fatalf("status=%q", status)
	}
	for _, row := range rows {
		if row.Kind == "run_end" {
			var payload map[string]any
			_ = json.Unmarshal(row.Extra["structured_result"], &payload)
			if payload["result"] != "普通文本" || payload["description"] != "提交缺失" || payload["err_msg"] != "未通过 submit_result 交付最终结果" {
				t.Fatalf("missing-submit result=%v", payload)
			}
		}
	}
}

type s1CDThenAnswerModel struct{ calls int }

func (m *s1CDThenAnswerModel) Complete(context.Context, llm.Request, func(llm.DeltaEvent)) (llm.Message, error) {
	m.calls++
	if m.calls == 1 {
		call := llm.ToolCall{ID: "cd-final", Type: "function"}
		call.Function.Name, call.Function.Arguments = "CD", `{"path":"/workspace/project"}`
		return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}}, nil
	}
	return llm.Message{Role: "assistant", Content: "done"}, nil
}

type s1CommittedCWDTool struct {
	changeTool
	state *CWDState
}

func (tool s1CommittedCWDTool) ApplyCommitted(result ToolResult) {
	if len(result.AppendRecords) > 0 && result.AppendRecords[0].Kind == "workspace_change" {
		tool.state.Set("/workspace/project")
	}
}

func TestS1FinalOutcomeKeepsCommittedWorkspaceCWD(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	service := engine.Server.(childServer)
	service.spec.CWD = "/workspace/old"
	service.spec.ToolNames = map[string]string{"CD": "workspace:CD"}
	service.spec.Raw = json.RawMessage(`{"session_id":"s1","user_id":"alice","cwd":"/workspace/old"}`)
	engine.Server, engine.Model = service, &s1CDThenAnswerModel{}
	engine.NewTools = func(ctx context.Context, _ serverapi.RunSpec, _ serverapi.Credential, _ map[string]string) (Tool, error) {
		state := CWDStateFromContext(ctx)
		if state == nil {
			t.Fatal("execution did not receive shared CWD state")
		}
		return s1CommittedCWDTool{state: state}, nil
	}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "cd-final", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"change workspace"`)}})
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	found := false
	for _, row := range s1ChatRecords(t, workspace) {
		if row.Kind == "run_end" {
			found = true
			if string(row.Extra["workspace_cwd"]) != `"/workspace/project"` {
				t.Fatalf("stale final cwd: %s", row.Extra["workspace_cwd"])
			}
		}
	}
	if !found {
		t.Fatal("missing run_end")
	}
}
