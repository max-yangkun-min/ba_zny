package loop

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/hooks"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type recoveryHookServer struct {
	childServer
	configs    []json.RawMessage
	refreshErr error
	refreshes  int
}

func (s *recoveryHookServer) PrepareRun(ctx context.Context, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	if lookup.Section == "context" {
		s.refreshes++
		if s.refreshErr != nil {
			return serverapi.PreparedRun{}, s.refreshErr
		}
	}
	return fixturePreparedRun(ctx, s, lookup)
}

func (s *recoveryHookServer) GetHookConfigs(context.Context, serverapi.Lookup) ([]json.RawMessage, error) {
	return s.configs, nil
}

type recoveryHookTool struct {
	Tool
	calls *int
	code  int
}

func (t recoveryHookTool) ExecuteHook(context.Context, string, string, time.Duration) (int, string, error) {
	(*t.calls)++
	return t.code, "guard response", nil
}

func TestChatStartRecoveryUsesDurablePrefix(t *testing.T) {
	original := []json.RawMessage{json.RawMessage(`{"hooks":{"ChatStart":[{"hooks":[{"command":"original"}]}]}}`)}
	changed := []json.RawMessage{json.RawMessage(`{"hooks":{"ChatStart":[{"hooks":[{"command":"changed"}]}]}}`)}
	for _, tc := range []struct {
		name, prefix             string
		configs                  []json.RawMessage
		code                     int
		noExecutor, refreshFails bool
		hookCalls, refreshes     int
		model                    bool
		reason                   string
	}{
		{name: "original-allows", configs: original, hookCalls: 1, refreshes: 1, model: true, reason: "completed"},
		{name: "original-denies", configs: original, code: 2, hookCalls: 1, reason: "chat_start_denied"},
		{name: "rules-removed", reason: "chat_start_rules_unavailable"},
		{name: "rules-changed", configs: changed, reason: "chat_start_rules_unavailable"},
		{name: "executor-missing", configs: original, noExecutor: true, reason: "chat_start_rules_unavailable"},
		{name: "started-with-deduplicated-input", prefix: "started", configs: original, reason: "chat_start_interrupted"},
		{name: "started-rules-removed", prefix: "started", reason: "chat_start_interrupted"},
		{name: "passed-refreshes", prefix: "passed", refreshes: 1, model: true, reason: "completed"},
		{name: "passed-refresh-fails", prefix: "passed", refreshFails: true, refreshes: 1, reason: "chat_start_context_failed"},
		{name: "ready", prefix: "ready", model: true, reason: "completed"},
		{name: "step-started", prefix: "step", model: true, reason: "completed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			engine, queue, workspace, _ := childRunFixture(t, false)
			// Request evidence requires the session header of a real journal.
			journal := filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl")
			journalContents := `{"kind":"session_header","id":"s1"}
{"kind":"message","id":"user-1","loop_name":"root","message":{"role":"user","content":"start"}}
`
			if err := os.WriteFile(journal, []byte(journalContents), 0600); err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			server := &recoveryHookServer{childServer: engine.Server.(childServer), configs: tc.configs}
			server.spec.Message = json.RawMessage(`"hello"`)
			if tc.refreshFails {
				server.refreshErr = errors.New("context unavailable")
			}
			engine.Server = server
			input := &runner.ChatInput{Message: json.RawMessage(`"hello"`), ClientRequestID: "request-original"}
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "crashed", Kind: "start", Input: input})
			digest := hooks.New(original, nil).ChatStartDigest()
			owned, err := queue.StartClaim(runner.WithClaimSetup(ctx, ctx, digest), workspace, engine.RunnerID, 2, claim, server.spec.Raw)
			if err != nil {
				t.Fatal(err)
			}
			appendRecord := func(entry sessions.Entry) {
				t.Helper()
				if _, err := owned.Append(ctx, entry); err != nil {
					t.Fatal(err)
				}
			}
			if tc.prefix != "" && tc.prefix != "step" {
				appendRecord(sessions.Entry{Kind: "message", ID: "dedup-input", ParentID: "user-1", LoopName: "root",
					Message: json.RawMessage(`{"role":"user","content":"hello"}`),
					Extra:   map[string]json.RawMessage{"client_request_id": json.RawMessage(`"request-original"`)}})
				for _, phase := range []string{"started", "passed", "ready"} {
					appendRecord(sessions.Entry{Kind: "chat_start_" + phase, LoopName: "root", Extra: map[string]json.RawMessage{"run_id": json.RawMessage(`"crashed"`)}})
					if phase == tc.prefix {
						break
					}
				}
			}
			if tc.prefix == "step" {
				record, err := sessions.StepEntry("step_start", sessions.StepBoundary{RunID: "crashed", TurnID: "crashed-turn", StepIndex: 0, TurnLimit: 5})
				if err != nil {
					t.Fatal(err)
				}
				appendRecord(record)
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
			claim = claimChildRun(t, queue, recovery)
			base := resultTool{ToolResult{Output: "unused"}}
			var calls int
			engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
				if tc.noExecutor {
					return base, nil
				}
				return recoveryHookTool{Tool: base, calls: &calls, code: tc.code}, nil
			}
			model := new(hookContextModel)
			engine.Model = model
			if err := engine.Run(ctx, claim); (err != nil) != tc.refreshFails {
				t.Fatalf("run: %v", err)
			}
			if calls != tc.hookCalls || server.refreshes != tc.refreshes || (model.messages != "") != tc.model {
				t.Fatalf("hooks=%d refreshes=%d model=%v", calls, server.refreshes, model.messages != "")
			}
			result, err := sessions.ReadRunResultAt(workspace, "s1", "crashed")
			if err != nil || result == nil || string(result.Extra["finish_reason"]) != `"`+tc.reason+`"` {
				t.Fatalf("terminal: %+v %v", result, err)
			}
			evidence, err := sessions.ReadRequestEvidenceAt(workspace, "s1", input.ClientRequestID)
			wantRejection := !tc.model && tc.code != 2
			if err != nil || evidence.Status != "consumed" || evidence.ExecutionID != "crashed" || evidence.PreLLMRejected != wantRejection {
				t.Fatalf("request evidence: %+v %v", evidence, err)
			}
		})
	}
}
