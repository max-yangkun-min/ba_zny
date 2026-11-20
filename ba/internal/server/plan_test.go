package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/plan"
	"github.com/blade-hq/blade-agent/ba/internal/socketiogateway"
)

func TestQueuedApprovalWaitsForNewRootRun(t *testing.T) {
	ctx := context.Background()
	dispatch, writes := dispatchFixture(t)
	if err := writes.Queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	dispatch.business.access = func(context.Context, string, string) (string, error) { return "owner", nil }
	status := "running"
	dispatch.business.control = func(context.Context, string) (runnerControlState, error) {
		return runnerControlState{Source: "runner", Status: status, RunID: "current"}, nil
	}
	writer, err := sessions.OpenWriter(writes.Workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = writer.Append(ctx, sessions.Entry{Kind: "session_header", ID: "s1"}); err != nil {
		t.Fatal(err)
	}
	writer.Close()
	options := map[string]any{"mode_override": "executing", "queue_when_running": false,
		"approve_plan": plan.Approval{PlanID: "draft", Revision: 1, ExpectedBranchTip: "tip"}}
	request := map[string]any{"session_id": "s1", "client_request_id": "approval-1", "options": options}
	handler := dispatch.business.handlers()["chat:append"]
	identity := socketiogateway.Identity{UserID: "u"}
	for range 2 {
		result, err := handler(ctx, identity, []any{request})
		if err != nil || result.(map[string]any)["status"] != "ok" {
			t.Fatalf("queue approval=%v err=%v", result, err)
		}
	}
	snapshot, err := dispatch.business.store.Snapshot(ctx, "s1")
	if err != nil || len(snapshot.Items) != 1 || !snapshot.Items[0].NextTurnOnly {
		t.Fatalf("approval receipt=%+v err=%v", snapshot, err)
	}
	if _, err := dispatch.business.deliver(ctx, "s1", snapshot.Items[0].ID, snapshot.Items[0].Version); err == nil {
		t.Fatal("explicit steer delivered an approval")
	}
	if err := dispatch.dispatch(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	if runs := pendingQueueRuns(t, writes.Queue); len(runs) != 0 {
		t.Fatalf("approved before running task ended: %+v", runs)
	}
	status = "waiting_for_input"
	if err := dispatch.dispatch(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	if runs := pendingQueueRuns(t, writes.Queue); len(runs) != 0 {
		t.Fatalf("approval consumed as an answer: %+v", runs)
	}
	status = "completed"
	prepare := dispatch.prepare
	dispatch.prepare = func(ctx context.Context, in, out any) error {
		options := string(in.(map[string]any)["options"].(json.RawMessage))
		if strings.Contains(options, "approve_plan") || !strings.Contains(options, `"mode":"executing"`) {
			t.Fatalf("wrong preparation options: %s", options)
		}
		return prepare(ctx, in, out)
	}
	if err := dispatch.dispatch(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	runs := pendingQueueRuns(t, writes.Queue)
	if len(runs) != 1 || runs[0].Kind != "start" || runs[0].Input.ApprovePlan == nil ||
		runs[0].Input.ApprovePlan.ExpectedBranchTip != "tip" || runs[0].Input.BranchTip != "" ||
		runs[0].Input.ClientRequestID != "approval-1" {
		t.Fatalf("approval intent was lost or selected a branch: %+v", runs)
	}
}

func TestPlanSummaryFollowsRewindAndTruncation(t *testing.T) {
	t.Run("SQLite", func(t *testing.T) { testPlanSummary(t, false) })
	t.Run("PostgreSQL", func(t *testing.T) { testPlanSummary(t, true) })
}

func testPlanSummary(t *testing.T, postgres bool) {
	t.Helper()
	ctx := context.Background()
	c, _ := finalizationFixtureDB(t, postgres)
	if _, err := c.DB.Exec(`ALTER TABLE sessions ADD COLUMN plan_summary TEXT`); err != nil {
		t.Fatal(err)
	}
	writer, err := sessions.OpenWriter(c.Workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	appendEntry := func(entry sessions.Entry) {
		t.Helper()
		if _, err := writer.Append(ctx, entry); err != nil {
			t.Fatal(err)
		}
	}
	summary := func(want string) {
		t.Helper()
		if err := c.Consume(ctx, "s1"); err != nil {
			t.Fatal(err)
		}
		var got sql.NullString
		if err := c.DB.QueryRow(`SELECT plan_summary FROM sessions WHERE id='s1'`).Scan(&got); err != nil || got.String != want || got.Valid != (want != "") {
			t.Fatalf("summary=%+v want=%q err=%v", got, want, err)
		}
	}
	graph := func(id, parent, title string, revision int) sessions.Entry {
		entry := plan.UpdateEntry(plan.PlanDocument{PlanID: id, Title: title, Revision: revision, Phase: plan.Executing})
		entry.ID, entry.ParentID = id, parent
		return entry
	}
	appendEntry(sessions.Entry{Kind: "message", ID: "before", Message: json.RawMessage(`{"role":"user","content":"start"}`)})
	appendEntry(graph("a", "before", "First plan", 1))
	summary("First plan")
	appendEntry(graph("edit-a", "a", "Edited plan", 2))
	summary("First plan") // A minor revision does not write the SQL summary.
	appendEntry(graph("b", "a", "Different plan", 1))
	summary("Different plan")
	appendEntry(sessions.Entry{Kind: "rewind_marker", TargetID: "edit-a"})
	summary("Edited plan")
	appendEntry(sessions.Entry{Kind: "rewind_marker", TargetID: "before"})
	summary("")
	appendEntry(sessions.Entry{Kind: "rewind_marker", TargetID: "a"})
	summary("First plan")
	if _, err := writer.TruncateTo(ctx, "before"); err != nil {
		t.Fatal(err)
	}
	summary("")
}

func TestPlanTurnsAndPublicShareSelectGraphWithRedaction(t *testing.T) {
	entry := plan.UpdateEntry(plan.PlanDocument{PlanID: "p", Title: "Roadmap", Phase: plan.Draft, Revision: 1,
		Nodes: []plan.PlanNode{{ID: "one", Label: "One", Status: plan.Pending, Note: "private note", AgentRef: &plan.PlanAgentRef{Agent: "private agent"}}}})
	entry.ID = "plan1"
	projector, err := NewBuilderProjectorFactory(func() *projections.ProjectionBuilder {
		return projections.NewBuilder(projections.BuilderOptions{})
	})
	if err != nil {
		t.Fatal(err)
	}
	handler, err := NewHistoryHandler(staticHistoryLoader{snapshot: HistorySnapshot{
		Entries: []sessions.Entry{entry}, ActiveBranch: entry.ID,
	}}, projector)
	if err != nil {
		t.Fatal(err)
	}
	db := sessionHandlerDB(t)
	if _, err := db.Exec(`
		CREATE TABLE session_shares(token TEXT PRIMARY KEY,session_id TEXT,created_by TEXT,created_at TEXT,expires_at TEXT,revoked INTEGER);
		INSERT INTO session_shares VALUES ('tok','owned','u1','2026-01-01T00:00:00Z',NULL,0);
	`); err != nil {
		t.Fatal(err)
	}
	share := NewExportShareHandler(ExportShareOptions{Reader: sessions.NewReader(db, sessions.SQLite),
		LoadSharedTurns: func(context.Context, string) (any, error) { return redactSharedContext([]sessions.Entry{entry}) },
		ProjectSharedTurns: func(_ context.Context, records []map[string]any) ([]projections.TurnProjection, error) {
			return projections.NewBuilder(projections.BuilderOptions{}).ProjectHistory(projections.HistoryInput{Entries: records, BranchSelected: true})
		},
	})
	for _, tc := range []struct{ query, want string }{
		{"", "plan_status"}, {"&plan_format=graph", "plan_update"}, {"", "plan_status"},
	} {
		turns := httptest.NewRecorder()
		handler.Turns(turns, requestForHistory("/api/sessions/s1/turns?limit=1"+tc.query))
		public := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "/api/share/tok?format=turns"+tc.query, nil)
		req.SetPathValue("token", "tok")
		share.PublicShareHandler().ServeHTTP(public, req)
		for _, response := range []*httptest.ResponseRecorder{turns, public} {
			body := response.Body.String()
			if response.Code != http.StatusOK || !strings.Contains(body, `"type":"`+tc.want+`"`) ||
				strings.Contains(body, "private note") || strings.Contains(body, "private agent") {
				t.Fatalf("query=%q status=%d body=%s", tc.query, response.Code, body)
			}
		}
	}
}

func TestLogPlanReplaySelectsBranchAndKeepsNativeBlock(t *testing.T) {
	ctx := context.Background()
	root, _ := replayFile(t, `{"kind":"message","id":"before","log_seq":1,"message":{"role":"user","content":"start"}}
{"kind":"plan_update","id":"a","parent_id":"before","log_seq":2,"data":{"plan_id":"p","title":"Selected","phase":"draft","revision":1,"nodes":[{"id":"step","label":"Step","note":"private note","status":"pending"}]}}
{"kind":"plan_update","id":"b","parent_id":"a","log_seq":3,"data":{"plan_id":"p","title":"Abandoned","phase":"draft","revision":2,"nodes":[]}}
{"kind":"rewind_marker","target_id":"a","log_seq":4}
`)
	reader := &RunnerLogReader{Workspace: root, SessionID: "s1"}
	records, err := reader.Read(ctx, 0)
	if err != nil {
		t.Fatal(err)
	}
	turns := replayTurns(records)
	updates := 0
	for _, turn := range turns {
		for _, block := range turn.Blocks {
			switch block.Type {
			case projections.ContentPlanStatus:
				t.Fatal("log returned the legacy mirror")
			case projections.ContentPlanUpdate:
				updates++
				encoded, _ := json.Marshal(block.Content)
				if turn.TurnID != "a" || strings.Contains(string(encoded), "private note") {
					t.Fatalf("wrong or unredacted active branch in log: %s", encoded)
				}
			}
		}
	}
	if updates != 1 {
		t.Fatalf("projected %d plans, want exactly the selected branch revision", updates)
	}
}
