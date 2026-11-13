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

type unavailablePreparationServer struct{ Server }

func (s unavailablePreparationServer) PrepareRun(context.Context, serverapi.Lookup) (serverapi.PreparedRun, error) {
	return serverapi.PreparedRun{}, &serverapi.StatusError{Path: "/internal/runner/prepare", Code: 503, Body: `{"detail":{"code":"sandbox_capacity_unavailable"}}`}
}

func TestPreparationCapacityKeepsInputAndDeduplicatesUntilOriginalRunStarts(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	original := engine.Server.(childServer)
	original.spec.ClientRequestID = "request-one"
	engine.Server = unavailablePreparationServer{original}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "run-one", Kind: "start", Input: &runner.ChatInput{ClientRequestID: "request-one", Message: json.RawMessage(`"pwd"`)}})
	for i := 0; i < 2; i++ {
		err := engine.Run(context.Background(), claim)
		var pending *PreclaimError
		if !errors.As(err, &pending) {
			t.Fatalf("must retain pending request: %v", err)
		}
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	count := 0
	for _, entry := range history.Entries {
		if entry.Kind == "run_start" {
			t.Fatal("blocked input was admitted")
		}
		if entry.Kind == "run_preparation" {
			count++
			if issue := sessions.PreparationFromEntry(entry); issue == nil || issue.RequestID != "request-one" || issue.RunID != "run-one" {
				t.Fatalf("wrong issue: %+v", issue)
			}
		}
	}
	if count != 1 {
		t.Fatalf("duplicate preparation records: %d", count)
	}
	engine.Server = original
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	history, err = sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	started, consumed := false, 0
	for _, entry := range history.Entries {
		if entry.Kind == "run_start" {
			started = true
		}
		var rid string
		_ = json.Unmarshal(entry.Extra["client_request_id"], &rid)
		if entry.Kind == "message" && rid == "request-one" {
			consumed++
		}
	}
	if !started || consumed != 1 {
		t.Fatalf("original input not consumed exactly once: start=%v inputs=%d", started, consumed)
	}
	original.spec.ClientRequestID = "request-two"
	engine.Server = original
	next := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "run-two", Kind: "start", Input: &runner.ChatInput{ClientRequestID: "request-two", Message: json.RawMessage(`"continue"`)}})
	if err := engine.Run(context.Background(), next); err != nil {
		t.Fatal(err)
	}
	history, err = sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	consumed = 0
	for _, entry := range history.Entries {
		var rid string
		_ = json.Unmarshal(entry.Extra["client_request_id"], &rid)
		if entry.Kind == "message" && rid == "request-two" {
			consumed++
		}
	}
	if consumed != 1 {
		t.Fatalf("next input consumption=%d", consumed)
	}
	before := len(history.Entries)
	if err := engine.reportPreparation(context.Background(), claim, sessions.SandboxCapacityCode); err != nil {
		t.Fatal(err)
	}
	history, err = sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil || len(history.Entries) != before {
		t.Fatalf("late error changed admitted run: %v", err)
	}
}
