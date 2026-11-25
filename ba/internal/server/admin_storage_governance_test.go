package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
)

func TestAdminStorageDeleteRequiresConfirmationAndSkipsActiveSessions(t *testing.T) {
	for _, postgres := range []bool{false, true} {
		name := "sqlite"
		if postgres {
			name = "postgres"
		}
		t.Run(name, func(t *testing.T) { testAdminStorageDelete(t, postgres) })
	}
}

func testAdminStorageDelete(t *testing.T, postgres bool) {
	ctx := context.Background()
	c, writes := finalizationFixtureDB(t, postgres)
	for _, statement := range []string{
		`ALTER TABLE sessions ADD COLUMN parent_session_id TEXT`,
		`CREATE TABLE user_admins(user_id TEXT PRIMARY KEY, source TEXT)`,
		`CREATE TABLE session_message_queues(session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,revision INTEGER NOT NULL,paused BOOLEAN NOT NULL,pause_reason TEXT,updated_at TEXT NOT NULL)`,
		`CREATE TABLE queued_chat_messages(id TEXT PRIMARY KEY,session_id TEXT NOT NULL,client_request_id TEXT,position INTEGER NOT NULL,content TEXT NOT NULL,version INTEGER NOT NULL,status TEXT NOT NULL,target_run_id TEXT,execution_id TEXT,error TEXT,input_kind TEXT,received_at TEXT,time_zone TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL)`,
		`CREATE TABLE prepared_chat_requests(session_id TEXT,client_request_id TEXT,payload TEXT)`,
		`INSERT INTO sessions(id,user_id,status,updated_at,intent) VALUES ('live','u','created','',''), ('locked','u','created','','')`,
	} {
		if _, err := c.DB.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	// Active lease and actual writer contention both need to skip. The old
	// deletion path could interrupt the owner while waiting for this lock.
	journal := []byte("{\"kind\":\"session_header\"}\n{legacy tail")
	for _, sid := range []string{"s1", "live", "locked"} {
		if err := os.MkdirAll(filepath.Join(c.Workspace, sid, ".blade", "history"), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(c.Workspace, sid, "workspace"), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(c.Workspace, sid, ".blade", "history", "session.jsonl"), journal, 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := writes.Queue.Client.Set(ctx, "sess:{live}:lease", "runner|u", time.Minute).Err(); err != nil {
		t.Fatal(err)
	}
	if err := writes.Queue.Heartbeat(ctx, "runner"); err != nil {
		t.Fatal(err)
	}
	lock, err := sessions.TryHistoryGuard(c.Workspace, "locked")
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()

	internal := http.NewServeMux()
	RegisterRunnerHistoryHandlers(internal, writes, c, maintenanceQueryFunc(func(ctx context.Context, request, out any) error {
		if request.(map[string]any)["session_id"] != "s1" {
			return errors.New("an active session reached the delete callback")
		}
		if _, err := c.DB.ExecContext(ctx, "DELETE FROM sessions WHERE id='s1'"); err != nil {
			return err
		}
		return json.Unmarshal([]byte(`{"deleted":true}`), out)
	}), func(context.Context, string) error { return errors.New("storage cleanup must not interrupt children") })

	console := &sessionConsoleHandler{database: c.DB, identity: func(_ context.Context, r *http.Request) (string, *bladeauth.Claims, error) {
		isAdmin := r.Header.Get("X-Test-Admin") == "yes"
		return "operator", &bladeauth.Claims{IsAdmin: &isAdmin}, nil
	}}
	h := &adminStorageHandler{
		console: console,
		store:   sessions.StorageGovernance{DB: c.DB, Workspace: c.Workspace, Activity: writes.Queue},
		maintenance: maintenanceQueryFunc(func(ctx context.Context, request, out any) error {
			input := request.(map[string]any)
			if input["operation"] != "storage-delete" || input["user_id"] != "u" {
				return errors.New("storage cleanup did not use the verified session owner")
			}
			payload, err := json.Marshal(map[string]any{"session_id": input["session_id"], "storage_cleanup": true})
			if err != nil {
				return err
			}
			response := httptest.NewRecorder()
			internal.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/internal/runner/history/delete", strings.NewReader(string(payload))).WithContext(ctx))
			if response.Code != 200 {
				return &serverapi.StatusError{Code: response.Code, Body: response.Body.String()}
			}
			return json.Unmarshal(response.Body.Bytes(), out)
		}),
	}
	mux := http.NewServeMux()
	for _, path := range []string{"POST /api/admin/storage/delete", "POST /api/admin/storage/compact", "GET /api/admin/storage/sessions", "GET /api/admin/storage/jobs/{job_id}"} {
		mux.Handle(path, h)
	}
	do := func(method, path, input string, admin bool) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, strings.NewReader(input))
		if admin {
			req.Header.Set("X-Test-Admin", "yes")
		}
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, req)
		return w
	}
	const deletePath = "/api/admin/storage/delete"
	for _, route := range []struct{ method, path string }{
		{"POST", deletePath}, {"POST", "/api/admin/storage/compact"}, {"GET", "/api/admin/storage/sessions"}, {"GET", "/api/admin/storage/jobs/x"},
	} {
		if w := do(route.method, route.path, "", false); w.Code != 403 {
			t.Fatalf("ordinary user: %s %d %s", route.path, w.Code, w.Body)
		}
	}
	for _, body := range []string{`{"session_ids":["s1"]}`, `{"session_ids":["s1"],"confirm":false}`} {
		if w := do("POST", deletePath, body, true); w.Code != 400 {
			t.Fatalf("expected confirmation error, got %d %s", w.Code, w.Body)
		}
	}
	w := do("POST", deletePath, `{"session_ids":["s1","live","locked","live"],"confirm":true}`, true)
	var job storageJob
	if err := json.Unmarshal(w.Body.Bytes(), &job); w.Code != 202 || err != nil || job.Total != 3 {
		t.Fatalf("start: %d %s %v", w.Code, w.Body, err)
	}
	jobPath := "/api/admin/storage/jobs/" + job.ID
	deadline := time.Now().Add(3 * time.Second)
	for job.Status == "running" && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
		w = do("GET", jobPath, "", true)
		if err := json.Unmarshal(w.Body.Bytes(), &job); w.Code != 200 || err != nil {
			t.Fatalf("get job: %d %s %v", w.Code, w.Body, err)
		}
	}
	if job.Status != "completed" || job.Done != 3 || job.Succeeded != 1 || job.Skipped != 2 || job.Failed != 0 ||
		job.Freed != int64(len(journal)) || job.Results[1].Reason != "会话正在运行中" || job.Results[2].Reason != "会话正在运行中" {
		t.Fatalf("unexpected job: %+v", job)
	}
	if _, err := os.Stat(filepath.Join(c.Workspace, "s1", ".blade", "history", "session.jsonl")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("history was not removed: %v", err)
	}
	for _, sid := range []string{"live", "locked"} {
		disk, err := os.ReadFile(filepath.Join(c.Workspace, sid, ".blade", "history", "session.jsonl"))
		if err != nil || string(disk) != string(journal) {
			t.Fatalf("active history changed for %s: %v", sid, err)
		}
	}
}
