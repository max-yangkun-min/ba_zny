package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
)

func TestFeedbackConversationOnlyAttachedOwnedHistoryBeforeCutoff(t *testing.T) {
	store := authChainStore(t)
	for _, statement := range []string{
		`CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT)`,
		`CREATE TABLE feedback_thread (id TEXT PRIMARY KEY, user_id TEXT, session_id TEXT, session_cutoff_at TEXT)`,
		`CREATE TABLE user_admins (user_id TEXT PRIMARY KEY, source TEXT)`,
		`INSERT INTO sessions VALUES ('attached', 'owner'), ('private', 'someone-else')`,
		`INSERT INTO feedback_thread VALUES ('allowed', 'owner', 'attached', '2026-12-03T01:00:02Z'), ('mismatch', 'owner', 'private', '2026-12-03T01:00:02Z'), ('unattached', 'owner', NULL, NULL)`,
	} {
		if _, err := store.DB.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	workspace := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, "attached", "workspace"), 0o755); err != nil {
		t.Fatal(err)
	}
	historyDir := filepath.Join(workspace, "attached", ".blade", "history")
	if err := os.MkdirAll(historyDir, 0o755); err != nil {
		t.Fatal(err)
	}
	history := strings.Join([]string{
		`{"kind":"message","id":"user","timestamp":"2026-12-03T01:00:00Z","message":{"role":"user","content":"question <system-reminder>private context</system-reminder>\n\n[附件: notes.txt] 已上传到工作区路径: /root/workspace/uploads/notes.txt"}}`,
		`{"kind":"message","id":"answer","parent_id":"user","timestamp":"2026-12-03T01:00:01Z","message":{"role":"assistant","content":"**answer**"}}`,
		`{"kind":"post_chat_followup","id":"artifact","timestamp":"2026-12-03T01:00:02Z","data":{"assistant_entry_id":"answer","final_artifacts":[{"target":"output/report.md","label":"Report"},{"target":"https://example.com","label":"External"}]}}`,
		`{"kind":"message","id":"later","parent_id":"answer","timestamp":"2026-12-03T01:00:03Z","message":{"role":"assistant","content":"later secret"}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(filepath.Join(historyDir, "session.jsonl"), []byte(history), 0o600); err != nil {
		t.Fatal(err)
	}
	loader := NewFileHistoryLoader(workspace)
	projector, err := NewBuilderProjectorFactory(func() *projections.ProjectionBuilder {
		return projections.NewBuilder(projections.BuilderOptions{})
	})
	if err != nil {
		t.Fatal(err)
	}
	handler, err := NewHistoryHandler(loader, projector)
	if err != nil {
		t.Fatal(err)
	}
	console := &sessionConsoleHandler{database: store.DB, identity: func(_ context.Context, r *http.Request) (string, *bladeauth.Claims, error) {
		role := r.Header.Get("Test-Role")
		return role, &bladeauth.Claims{Role: role}, nil
	}}
	endpoint := feedbackConversationHandler(store.DB, console, handler, loader)
	for _, tc := range []struct {
		thread, role string
		status       int
	}{
		{"allowed", "admin", 200}, {"allowed", "user", 403},
		{"unattached", "admin", 404}, {"mismatch", "admin", 404}, {"private", "admin", 404},
	} {
		request := httptest.NewRequest(http.MethodGet, "/api/admin/feedback/"+tc.thread+"/conversation", nil)
		request.SetPathValue("thread_id", tc.thread)
		request.Header.Set("Test-Role", tc.role)
		response := httptest.NewRecorder()
		endpoint.ServeHTTP(response, request)
		if response.Code != tc.status {
			t.Fatalf("%s %s status=%d body=%s", tc.role, tc.thread, response.Code, response.Body)
		}
		if tc.status == 200 {
			const expected = `{"messages":[{"role":"user","content":"question \n\nnotes.txt"},{"role":"assistant","content":"**answer**"}],"files":["report.md"]}`
			if strings.TrimSpace(response.Body.String()) != expected {
				t.Fatalf("unexpected excerpt: %s", response.Body)
			}
		}
	}
}
