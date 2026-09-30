package loop

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestStreamingTurnIDEqualsDurableAssistantID(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	engine.Model = &fakeModel{}
	tool := &fakeTool{}
	engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return tool, nil
	}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"})
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	var turn string
	pairs := 0
	for _, entry := range history.Entries {
		if entry.Kind == "step_start" {
			if err := json.Unmarshal(entry.Extra["turn_id"], &turn); err != nil {
				t.Fatal(err)
			}
		}
		if entry.Kind == "message" {
			var msg struct {
				Role string `json:"role"`
			}
			_ = json.Unmarshal(entry.Message, &msg)
			if msg.Role == "assistant" {
				if turn == "" || entry.ID != turn {
					t.Fatalf("stream turn %q != persisted assistant %q", turn, entry.ID)
				}
				pairs++
				turn = ""
			}
		}
	}
	if pairs != 2 {
		t.Fatalf("paired turns=%d", pairs)
	}
}

type deletedAdmissionServer struct {
	childServer
	workspace string
	checked   bool
	t         *testing.T
}

func (s *deletedAdmissionServer) GetExecutionBinding(context.Context, serverapi.Lookup) (serverapi.ExecutionBinding, error) {
	guard, err := sessions.TryHistoryGuard(s.workspace, "s1")
	if err == nil {
		guard.Close()
		s.t.Fatal("authority checked before acquiring history lock")
	}
	if !errors.Is(err, sessions.ErrHistoryBusy) {
		s.t.Fatalf("unexpected guard error: %v", err)
	}
	s.checked = true
	return serverapi.ExecutionBinding{}, &serverapi.StatusError{Code: 404}
}
func TestNewRunRechecksDeletedSessionUnderClaimBeforeExecution(t *testing.T) {
	engine, queue, workspace, model := childRunFixture(t, false)
	authority := &deletedAdmissionServer{childServer: engine.Server.(childServer), workspace: workspace, t: t}
	engine.Server = authority
	engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		t.Fatal("deleted session opened execution")
		return nil, nil
	}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"})
	if err := engine.Run(context.Background(), claim); err == nil {
		t.Fatal("deleted session admitted")
	}
	if !authority.checked || (model.parentCalls != 0 || model.childCalls != 0) {
		t.Fatal("deleted session used model or missed authority check")
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range history.Entries {
		if entry.Kind == "run_end" && string(entry.Extra["status"]) == `"completed"` {
			t.Fatal("deleted session reported success")
		}
	}
}
