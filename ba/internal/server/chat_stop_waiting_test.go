package server

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
)

func TestStopWaitingQuestionReleasesQueuedInputWithoutAnswer(t *testing.T) {
	for _, name := range []string{"current", "targeted", "queue-policy"} {
		t.Run(name, func(t *testing.T) {
			c, d := chatRuntimeFixture(t)
			var notified bool
			c.business.broadcast = func(_ context.Context, event, sid string, payload any) error {
				data, _ := payload.(map[string]any)
				if event == "chat:end" && sid == "s1" && data["status"] == "interrupted" && data["chat_run_id"] == "question-run" {
					notified = true
				}
				return nil
			}
			ctx := context.Background()
			writes := runner.HistoryWrites{Workspace: c.business.workspace, Queue: c.queue}
			w, err := writes.Open(ctx, "s1")
			if err != nil {
				t.Fatal(err)
			}
			start, _ := sessions.RunStartEntry("question-run", json.RawMessage(`{"branch_tip":""}`))
			question := sessions.Entry{Kind: "message", ID: "question", LoopName: "root", Message: json.RawMessage(`{"role":"assistant","tool_calls":[{"id":"q1","function":{"name":"AskUserQuestion","arguments":"{}"}}]}`)}
			end, _ := sessions.RunEndEntry("question-run", sessions.RunOutcome{Status: "waiting_for_input", PauseToolData: json.RawMessage(`{"name":"builtin:AskUserQuestion","tool_call_id":"q1"}`)})
			for _, e := range []sessions.Entry{start, question, end} {
				if _, err = w.Append(ctx, e); err != nil {
					t.Fatal(err)
				}
			}
			if err = w.Close(); err != nil {
				t.Fatal(err)
			}
			control := func(context.Context, string) (runnerControlState, error) {
				h, e := sessions.ReadRootMetadataAt(c.business.workspace, "s1")
				s := runnerControlState{Source: "runner", AdmissionLogSeq: sessions.AdmissionLogSeq(h)}
				if latest := sessions.ActiveBusinessRun(h); latest != nil {
					_ = json.Unmarshal(latest.Extra["run_id"], &s.RunID)
					s.Status = sessions.BusinessRunStatus(*latest)
				}
				return s, e
			}
			d.business.broadcast = c.business.broadcast
			c.business.control = control
			d.business.control = control
			request := "ordinary-message"
			options := json.RawMessage(`{}`)
			if name == "queue-policy" {
				options = json.RawMessage(`{"queue_when_running":true,"release_native_wait":true}`)
			}
			if _, err = d.business.store.Enqueue(ctx, "s1", "change the topic", &request, options); err != nil {
				t.Fatal(err)
			}
			if err = d.scan(ctx); err != nil {
				t.Fatal(err)
			}
			if len(pendingQueueRuns(t, d.queue)) != 0 {
				t.Fatal("input started during native wait")
			}
			target := ""
			if name == "targeted" {
				target = "question-run"
			}
			if name != "queue-policy" {
				if _, err = c.stop(ctx, "s1", target); err != nil {
					t.Fatal(err)
				}
			}
			if !notified {
				t.Fatal("live SDK did not receive chat:end")
			}
			h, err := sessions.ReadRootMetadataAt(c.business.workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			if latest := sessions.ActiveBusinessRun(h); latest == nil || sessions.BusinessRunStatus(*latest) != "interrupted" {
				t.Fatalf("wait not interrupted: %+v", latest)
			}
			if len(sessions.PendingQuestions(h)) != 0 {
				t.Fatal("cancelled wait still accepts native answers")
			}
			projector, factoryErr := NewBuilderProjectorFactory(func() *projections.ProjectionBuilder { return projections.NewBuilder(projections.BuilderOptions{}) })
			if factoryErr != nil {
				t.Fatal(factoryErr)
			}
			turns, projectionErr := projector.ProjectHistorySnapshot(ctx, snapshotFromEntries(h.Entries), true)
			if projectionErr != nil || len(turns) != 1 || turns[0].ToolCalls[0].Status != projections.ToolCancelled {
				t.Fatalf("history endpoint still exposes native wait: %+v %v", turns, projectionErr)
			}
			for _, e := range h.Entries {
				if e.Kind == "ask_user_answer" {
					t.Fatal("ordinary input was turned into an answer")
				}
			}
			if err = d.scan(ctx); err != nil {
				t.Fatal(err)
			}
			runs := pendingQueueRuns(t, d.queue)
			if len(runs) != 1 || runs[0].Input.ClientRequestID != request {
				t.Fatalf("queued input not released: %+v", runs)
			}
		})
	}
}
