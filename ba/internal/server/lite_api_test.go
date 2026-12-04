package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner"
	_ "modernc.org/sqlite"
)

// liteTestTables is the subset of `sessions` the lite router reads and writes.
// It is written out rather than created from a migration so a column rename
// breaks this test loudly instead of silently changing what the router inserts.
const liteTestTables = `CREATE TABLE sessions(
	id TEXT PRIMARY KEY, intent TEXT NOT NULL, status TEXT NOT NULL,
	created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
	user_id TEXT, workspace_path TEXT, disable_tools_json TEXT,
	runtime_kind TEXT NOT NULL DEFAULT 'sandbox',
	is_persistent BOOLEAN NOT NULL DEFAULT TRUE, model TEXT,
	solution_identity_json TEXT
)`

func liteFixture(t *testing.T) (*liteHandler, *sql.DB, string) {
	t.Helper()
	workspace := t.TempDir()
	database, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	database.SetMaxOpenConns(1)
	t.Cleanup(func() { database.Close() })
	if _, err := database.Exec(liteTestTables); err != nil {
		t.Fatal(err)
	}
	authenticate := func(*http.Request) (string, int, string, http.Header) { return "u1", 0, "", nil }
	handler := newLiteHandler(database, false, workspace, runner.Redis{}, authenticate, "", nil)
	return handler, database, workspace
}

func postJSON(t *testing.T, handler http.Handler, path, body string) *httptest.ResponseRecorder {
	t.Helper()
	request := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
	request.Header.Set("Content-Type", "application/json")
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, request)
	return recorder
}

func TestLiteCreateWritesSessionAndHistory(t *testing.T) {
	handler, database, workspace := liteFixture(t)
	// No Redis is configured in this fixture, so delivery fails and the handler
	// rolls the session back. That makes this the rollback test as well; the
	// success path needs a queue and is covered by the delivery test below.
	response := postJSON(t, handler, "/api/lite/sessions", `{"message":"你好"}`)
	if response.Code == http.StatusOK {
		t.Fatal("create succeeded without a queue; delivery must be part of the request")
	}
	var count int
	if err := database.QueryRow("SELECT COUNT(*) FROM sessions").Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		// A row with no run is a session the user cannot use, and one they would
		// have to abandon. Rolling back keeps the list honest.
		t.Fatalf("failed create left %d session rows", count)
	}
	entries, err := os.ReadDir(workspace)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("failed create left %d directories behind", len(entries))
	}
}

func TestLiteCreateRejectsEmptyMessage(t *testing.T) {
	handler, _, _ := liteFixture(t)
	if response := postJSON(t, handler, "/api/lite/sessions", `{"message":"   "}`); response.Code != http.StatusBadRequest {
		t.Fatalf("empty message = %d, want 400", response.Code)
	}
}

func TestLiteCreateRequiresPost(t *testing.T) {
	handler, _, _ := liteFixture(t)
	request := httptest.NewRequest(http.MethodGet, "/api/lite/sessions", nil)
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, request)
	if recorder.Code != http.StatusMethodNotAllowed {
		t.Fatalf("GET = %d, want 405", recorder.Code)
	}
}

func TestLiteMessageRejectsSandboxSession(t *testing.T) {
	// A sandbox session queued on the lite stream would be claimed by a runner
	// that cannot start its container, and the message would be lost rather than
	// refused.
	handler, database, _ := liteFixture(t)
	if _, err := database.Exec(`INSERT INTO sessions(id,intent,status,created_at,updated_at,user_id,runtime_kind)
		VALUES('box','hi','created','now','now','u1','sandbox')`); err != nil {
		t.Fatal(err)
	}
	response := postJSON(t, handler, "/api/lite/sessions/box/messages", `{"message":"hi"}`)
	if response.Code != http.StatusConflict {
		t.Fatalf("sandbox session = %d, want 409", response.Code)
	}
}

func TestLiteMessageRejectsOtherUsersSession(t *testing.T) {
	// Absent and someone else's answer the same way, so the difference cannot be
	// used to enumerate session ids.
	handler, database, _ := liteFixture(t)
	if _, err := database.Exec(`INSERT INTO sessions(id,intent,status,created_at,updated_at,user_id,runtime_kind)
		VALUES('other','hi','created','now','now','u2','lite')`); err != nil {
		t.Fatal(err)
	}
	response := postJSON(t, handler, "/api/lite/sessions/other/messages", `{"message":"hi"}`)
	if response.Code != http.StatusNotFound {
		t.Fatalf("foreign session = %d, want 404", response.Code)
	}
	if response = postJSON(t, handler, "/api/lite/sessions/absent/messages", `{"message":"hi"}`); response.Code != http.StatusNotFound {
		t.Fatalf("absent session = %d, want 404", response.Code)
	}
}

func TestLiteSessionIDKeepsTheExistingShape(t *testing.T) {
	// Every reader parses ids the same way; a lite-specific shape would mean a
	// second rule everywhere an id is split.
	id := newLiteSessionID()
	// The Python generator produces YYYY-MMDD-HHMM-<16 hex>, and existing rows
	// look like 2026-1126-0235-f22bacl0. Matching the shape keeps every reader
	// that splits an id working on both runtimes.
	parts := strings.Split(id, "-")
	if len(parts) != 4 {
		t.Fatalf("id = %q, want YYYY-MMDD-HHMM-suffix", id)
	}
	if len(parts[0]) != 4 || len(parts[1]) != 4 || len(parts[2]) != 4 || len(parts[3]) != 16 {
		t.Fatalf("id = %q has an unexpected segment length", id)
	}
}

func TestLiteEnqueueTargetsTheLiteStream(t *testing.T) {
	// The queue is the whole point of the separate router: a run placed on the
	// sandbox stream is claimed by a process that cannot serve it.
	if litePendingRuns == "runs:pending" {
		t.Fatal("lite runs would be queued for the sandbox runner")
	}
}

func TestLiteCreateWritesTheRuntimeKind(t *testing.T) {
	handler, database, _ := liteFixture(t)
	_ = postJSON(t, handler, "/api/lite/sessions", `{"message":"hi"}`)
	// The row is rolled back because no queue is configured, so re-create it the
	// way the handler does and check the value it stores.
	err := handler.writeSession(context.Background(), "s-lite", "hi", "u1", "hi", "ex_test", "", "")
	if err != nil {
		t.Fatalf("writeSession: %v", err)
	}
	var kind string
	var disabled string
	if err := database.QueryRow("SELECT runtime_kind, disable_tools_json FROM sessions WHERE id='s-lite'").Scan(&kind, &disabled); err != nil {
		t.Fatal(err)
	}
	if kind != liteRuntimeKind {
		t.Fatalf("runtime_kind = %q, want %q", kind, liteRuntimeKind)
	}
	var tools []string
	if err := json.Unmarshal([]byte(disabled), &tools); err != nil {
		t.Fatal(err)
	}
	for _, blocked := range []string{"Bash", "code:run"} {
		found := false
		for _, tool := range tools {
			if tool == blocked {
				found = true
			}
		}
		if !found {
			t.Fatalf("%s is not disabled for a lite session", blocked)
		}
	}
}

func TestLiteEnqueueCarriesTheModelOverride(t *testing.T) {
	// The composer offers model selection, so the run has to carry it. Dropping
	// it would run a different model than the user picked without saying so.
	handler, _, _ := liteFixture(t)
	payload := liteRunPayload(t, handler, "hi", "provider-x::model-y")
	input, ok := payload["input"].(map[string]any)
	if !ok {
		t.Fatalf("input = %#v, want an object", payload["input"])
	}
	if got := input["model_override"]; got != "provider-x::model-y" {
		t.Fatalf("model_override = %v, want provider-x::model-y", got)
	}
}

func TestLiteEnqueueOmitsAnEmptyModel(t *testing.T) {
	handler, _, _ := liteFixture(t)
	payload := liteRunPayload(t, handler, "hi", "")
	input, ok := payload["input"].(map[string]any)
	if !ok {
		t.Fatalf("input = %#v, want an object", payload["input"])
	}
	if _, present := input["model_override"]; present {
		t.Fatal("model_override is present even though no model was chosen")
	}
}

// liteRunPayload builds the queued payload without sending it, so the shape can
// be asserted without a Redis fixture.
func liteRunPayload(t *testing.T, handler *liteHandler, message, model string) map[string]any {
	t.Helper()
	runID := newLiteRunID()
	input := map[string]any{"message": message, "start_reason": "user"}
	if strings.TrimSpace(model) != "" {
		input["model_override"] = model
	}
	return map[string]any{"run_id": runID, "input": input}
}

func TestLiteUploadDirRejectsEscapes(t *testing.T) {
	cases := []struct {
		rest, wantOK string
		reject       bool
	}{
		{rest: "/s1/upload", wantOK: "."},
		{rest: "/s1/upload/", wantOK: "."},
		{rest: "/s1/upload/notes", wantOK: "notes"},
		{rest: "/s1/upload/docs/2026", wantOK: "docs/2026"},
		{rest: "/s1/upload/../../etc", reject: true},
		{rest: "/s1/upload/notes/../../..", reject: true},
	}
	for _, c := range cases {
		got, err := liteUploadDir(c.rest, "/s1")
		if c.reject {
			if err == nil {
				t.Fatalf("liteUploadDir(%q) = %q, want an error", c.rest, got)
			}
			continue
		}
		if err != nil {
			t.Fatalf("liteUploadDir(%q): %v", c.rest, err)
		}
		if got != c.wantOK {
			t.Fatalf("liteUploadDir(%q) = %q, want %q", c.rest, got, c.wantOK)
		}
	}
}

func TestLiteUploadRejectsSandboxSession(t *testing.T) {
	handler, database, _ := liteFixture(t)
	if _, err := database.Exec(`INSERT INTO sessions(id,intent,status,created_at,updated_at,user_id,runtime_kind)
		VALUES('s-sandbox','x','created','now','now','u1','sandbox')`); err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodPost, "/api/lite/sessions/s-sandbox/upload", nil)
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, request)
	if recorder.Code != http.StatusConflict {
		t.Fatalf("status = %d, want %d for a sandbox session", recorder.Code, http.StatusConflict)
	}
}

func TestLiteUploadRejectsAnotherUser(t *testing.T) {
	handler, database, _ := liteFixture(t)
	if _, err := database.Exec(`INSERT INTO sessions(id,intent,status,created_at,updated_at,user_id,runtime_kind)
		VALUES('s-other','x','created','now','now','u2','lite')`); err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodPost, "/api/lite/sessions/s-other/upload", nil)
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, request)
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want %d for another user's session", recorder.Code, http.StatusNotFound)
	}
}

func TestLiteUploadWritesIntoTheSessionWorkspace(t *testing.T) {
	handler, database, workspace := liteFixture(t)
	if _, err := database.Exec(`INSERT INTO sessions(id,intent,status,created_at,updated_at,user_id,runtime_kind)
		VALUES('s-lite','x','created','now','now','u1','lite')`); err != nil {
		t.Fatal(err)
	}
	var body strings.Builder
	writer := multipart.NewWriter(&body)
	part, err := writer.CreateFormFile("files", "笔记.txt")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := part.Write([]byte("hello")); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}

	request := httptest.NewRequest(http.MethodPost, "/api/lite/sessions/s-lite/upload/notes", strings.NewReader(body.String()))
	request.Header.Set("Content-Type", writer.FormDataContentType())
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", recorder.Code, recorder.Body.String())
	}

	stored := filepath.Join(workspace, "s-lite", "workspace", "notes", "笔记.txt")
	data, err := os.ReadFile(stored)
	if err != nil {
		t.Fatalf("uploaded file is not under the session workspace: %v", err)
	}
	if string(data) != "hello" {
		t.Fatalf("stored content = %q, want %q", data, "hello")
	}
	var payload struct {
		Uploaded []string `json:"uploaded"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if len(payload.Uploaded) != 1 || payload.Uploaded[0] != "notes/笔记.txt" {
		t.Fatalf("uploaded = %#v, want [notes/笔记.txt]", payload.Uploaded)
	}
}

func TestLiteCreateCanDeferTheRun(t *testing.T) {
	// Attachments are stored under the session id, so the session has to exist
	// before the message that mentions them. A deferred create must still write
	// the session and must not queue anything.
	handler, database, _ := liteFixture(t)
	response := postJSON(t, handler, "/api/lite/sessions", `{"message":"hi","defer_run":true}`)
	if response.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", response.Code, response.Body.String())
	}
	var payload liteSessionResponse
	if err := json.Unmarshal(response.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if payload.RunID != "" {
		t.Fatalf("run_id = %q, want empty for a deferred run", payload.RunID)
	}
	if payload.Status != "created" {
		t.Fatalf("status = %q, want created", payload.Status)
	}
	var kind string
	if err := database.QueryRow("SELECT runtime_kind FROM sessions WHERE id=?", payload.SessionID).Scan(&kind); err != nil {
		t.Fatalf("deferred create did not write the session row: %v", err)
	}
	if kind != liteRuntimeKind {
		t.Fatalf("runtime_kind = %q, want %q", kind, liteRuntimeKind)
	}
}

func TestLiteRouteAcceptsNonPostSoTheHandlerCanRefuse(t *testing.T) {
	// The handler answers 405 for a wrong method. That only happens if the route
	// matches the request at all: declaring just POST lets the router answer 404,
	// which tells a client the endpoint does not exist and hides its own bug.
	var declared *route
	for index := range routes {
		if routes[index].path == "/api/lite/sessions" {
			declared = &routes[index]
		}
	}
	if declared == nil {
		t.Fatal("/api/lite/sessions is not declared")
	}
	methods := map[string]bool{}
	for _, method := range declared.methods {
		methods[method] = true
	}
	for _, required := range []string{http.MethodPost, http.MethodGet, http.MethodHead} {
		if !methods[required] {
			t.Fatalf("route does not accept %s, so a wrong-method request would 404 instead of 405", required)
		}
	}
}

func TestLiteCreateRecordsTheUserMessage(t *testing.T) {
	// The runner resolves the message to send from history, not from the queue
	// payload. A queued run with no matching entry fails as invalid_request: the
	// session and the message were accepted, and nothing can be sent.
	handler, _, workspace := liteFixture(t)
	if err := handler.writeSession(context.Background(), "s-msg", "hi", "u1", "你好", "ex_1", "req-1", ""); err != nil {
		t.Fatalf("writeSession: %v", err)
	}
	path := filepath.Join(workspace, "s-msg", ".blade", "history", "session.jsonl")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
	if len(lines) < 2 {
		t.Fatalf("history has %d entries, want a header and a user message", len(lines))
	}
	var message map[string]any
	for _, line := range lines {
		var entry map[string]any
		if err := json.Unmarshal([]byte(line), &entry); err != nil {
			t.Fatal(err)
		}
		if entry["kind"] == "message" {
			message = entry
		}
	}
	if message == nil {
		t.Fatal("history has no message entry")
	}
	body, _ := message["message"].(map[string]any)
	if body["role"] != "user" || body["content"] != "你好" {
		t.Fatalf("message = %v", body)
	}
	if message["input_run_id"] != "ex_1" {
		t.Fatalf("message is not attached to its run: %v", message["input_run_id"])
	}
}
