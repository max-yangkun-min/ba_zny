package server

import (
	"archive/zip"
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/host/workspace"
	_ "modernc.org/sqlite"
)

func TestSessionHasSolutionIdentityMatchesLegacyProjection(t *testing.T) {
	legacy := "legacy-solution"
	for name, tc := range map[string]struct {
		session sessions.Session
		want    bool
	}{
		"missing":            {want: false},
		"empty identity":     {session: sessions.Session{SolutionIdentity: []byte(" ")}, want: false},
		"null identity":      {session: sessions.Session{SolutionIdentity: []byte("null")}, want: false},
		"current identity":   {session: sessions.Session{SolutionIdentity: []byte(`{"solution_id":"x"}`)}, want: true},
		"legacy solution id": {session: sessions.Session{SolutionID: &legacy}, want: true},
	} {
		t.Run(name, func(t *testing.T) {
			if got := sessionHasSolutionIdentity(tc.session); got != tc.want {
				t.Fatalf("sessionHasSolutionIdentity()=%v want %v", got, tc.want)
			}
		})
	}
}

func TestResolveSessionSkillSnapshotUsesLocalUserRuntimeHome(t *testing.T) {
	workspace := t.TempDir()
	owner := "alice@example.com"
	session := sessions.Session{ID: "session-1", UserID: &owner}

	got, err := resolveSessionSkillSnapshot(
		context.Background(), workspace, session.ID, session, nil,
	)
	if err != nil {
		t.Fatal(err)
	}
	want := filepath.Join(
		workspace, "users", "alice-example.com", ".blade", "runtime", session.ID, "skills",
	)
	if got != want {
		t.Fatalf("skill snapshot=%q want %q", got, want)
	}
}

func TestResolveSessionSkillSnapshotKeepsOwnerlessFallback(t *testing.T) {
	workspace := t.TempDir()
	session := sessions.Session{ID: "ownerless"}

	got, err := resolveSessionSkillSnapshot(
		context.Background(), workspace, session.ID, session, nil,
	)
	if err != nil {
		t.Fatal(err)
	}
	want := filepath.Join(workspace, session.ID, ".runtime", "skills")
	if got != want {
		t.Fatalf("skill snapshot=%q want %q", got, want)
	}
}

func TestLocalSessionSkillSnapshotHonorsRequiredAndOptionalExports(t *testing.T) {
	workspace := t.TempDir()
	owner := "alice@example.com"
	session := sessions.Session{ID: "session-1", UserID: &owner}
	sessionRoot := filepath.Join(workspace, "users", "alice-example.com", "智能助手工作空间", session.ID)
	if err := os.MkdirAll(sessionRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	skillRoot, err := resolveSessionSkillSnapshot(
		context.Background(), workspace, session.ID, session, nil,
	)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(skillRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(skillRoot, "SKILL.md"), []byte("skill"), 0o600); err != nil {
		t.Fatal(err)
	}
	files, err := collectExportFiles(session.ID, ExportSource{
		Workspace:            sessionRoot,
		SkillSnapshot:        skillRoot,
		RequireSkillSnapshot: true,
	})
	if err != nil {
		t.Fatalf("required local snapshot export: %v", err)
	}
	if len(files) != 1 || files[0].archivePath != session.ID+"/.blade/session-skills/SKILL.md" {
		t.Fatalf("required export files=%+v", files)
	}
	if err := os.RemoveAll(skillRoot); err != nil {
		t.Fatal(err)
	}
	if _, err := collectExportFiles(session.ID, ExportSource{
		Workspace:            sessionRoot,
		SkillSnapshot:        skillRoot,
		RequireSkillSnapshot: false,
	}); err != nil {
		t.Fatalf("optional local snapshot export should tolerate a missing snapshot: %v", err)
	}
}

func TestCollectExportFilesFiltersPlatformAndUnsafeEntries(t *testing.T) {
	root := t.TempDir()
	os.WriteFile(filepath.Join(root, "notes.txt"), []byte("ok"), 0o600)
	os.Mkdir(filepath.Join(root, "node_modules"), 0o700)
	os.WriteFile(filepath.Join(root, "node_modules", "dep.js"), []byte("skip"), 0o600)
	files, err := collectExportFiles("s1", ExportSource{Workspace: root})
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 1 || files[0].archivePath != "s1/notes.txt" {
		t.Fatalf("files=%+v", files)
	}
}

func TestCollectExportFilesFiltersIgnoredDirectoriesAtEveryDepth(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "app", "node_modules", "pkg"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "app", "node_modules", "pkg", "bad.js"), []byte("skip"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "app", "keep.txt"), []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	files, err := collectExportFiles("s1", ExportSource{Workspace: root})
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 1 || files[0].archivePath != "s1/app/keep.txt" {
		t.Fatalf("files=%+v", files)
	}
}

func TestPublicShareHandlerAppliesCORS(t *testing.T) {
	h := NewExportShareHandler(ExportShareOptions{})
	r := httptest.NewRequest("GET", "/api/share/t", nil)
	r.SetPathValue("token", "t")
	r.Header.Set("Origin", "https://app.example")
	w := httptest.NewRecorder()
	h.PublicShareHandler().ServeHTTP(w, r)
	if w.Code != 500 || w.Header().Get("Access-Control-Allow-Origin") != "https://app.example" {
		t.Fatalf("status=%d cors=%q", w.Code, w.Header().Get("Access-Control-Allow-Origin"))
	}
}

func TestRedactSharedContextRemovesPrivateMessages(t *testing.T) {
	value, err := redactSharedContext([]any{
		map[string]any{"kind": "context", "message": map[string]any{"content": "secret"}},
		map[string]any{"kind": "message", "message": map[string]any{"content": "public"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	items := value.([]any)
	if _, ok := items[0].(map[string]any)["message"]; ok {
		t.Fatal("context message was not redacted")
	}
	if _, ok := items[1].(map[string]any)["message"]; !ok {
		t.Fatal("ordinary message was redacted")
	}
}

func TestRedactSharedContextStripsInternalFullState(t *testing.T) {
	value, err := redactSharedContext([]any{
		map[string]any{"kind": "context", "data": map[string]any{
			"revision":          "sha256:x",
			"full_content":      "secret complete state",
			"update_format":     "diff",
			"baseline_revision": "sha256:y",
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	data := value.([]any)[0].(map[string]any)["data"].(map[string]any)
	if data["revision"] != "sha256:x" {
		t.Fatalf("revision lost: %#v", data)
	}
	for _, field := range []string{"full_content", "update_format", "baseline_revision"} {
		if _, ok := data[field]; ok {
			t.Fatalf("internal field %s leaked into share", field)
		}
	}
}

func TestStripInternalContextDataOnlyTouchesContextEntries(t *testing.T) {
	value := map[string]any{
		"kind": "message",
		"data": map[string]any{"full_content": "ordinary"},
	}
	stripInternalContextData(value)
	if _, ok := value["data"].(map[string]any)["full_content"]; !ok {
		t.Fatal("non-context entry data was stripped")
	}
}

func TestRedactSharedContextOnlyTouchesTopLevelEntries(t *testing.T) {
	value, err := redactSharedContext([]any{
		map[string]any{"kind": "message", "message": map[string]any{
			"parts": []any{map[string]any{"kind": "context", "message": map[string]any{"content": "nested"}}},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	entry := value.([]any)[0].(map[string]any)
	nested := entry["message"].(map[string]any)["parts"].([]any)[0].(map[string]any)
	if _, ok := nested["message"]; !ok {
		t.Fatal("nested context message was unexpectedly redacted")
	}
}

func TestActiveBranchEntriesOmitsAbandonedSiblingsAndKeepsAnnotations(t *testing.T) {
	active := "active"
	history := sessions.History{
		Entries: []sessions.Entry{
			{Kind: "message", ID: "root"},
			{Kind: "message", ID: "abandoned", ParentID: "root"},
			{Kind: "message", ID: active, ParentID: "root"},
			{Kind: "post_chat_followup", ID: "annotation"},
			{Kind: "turn_timing", ID: "timing"},
		},
		ActiveBranch: active,
	}
	entries := history.ActiveBranchEntries()
	ids := make([]string, 0, len(entries))
	for _, entry := range entries {
		ids = append(ids, entry.ID)
	}
	want := []string{"root", active, "annotation", "timing"}
	if !reflect.DeepEqual(ids, want) {
		t.Fatalf("active entries=%v, want %v", ids, want)
	}
}

func TestRevokeShareReturnsContract(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE session_shares(token TEXT PRIMARY KEY,session_id TEXT,created_by TEXT,created_at TEXT,expires_at TEXT,revoked INTEGER); INSERT INTO session_shares VALUES ('tok','s1','u1','2026-01-01T00:00:00Z',NULL,0)`); err != nil {
		t.Fatal(err)
	}
	h := NewExportShareHandler(ExportShareOptions{Reader: sessions.NewReader(db, sessions.SQLite)})
	r := httptest.NewRequest("DELETE", "/api/sessions/s1/share/tok", nil)
	r.SetPathValue("session_id", "s1")
	r.SetPathValue("token", "tok")
	w := httptest.NewRecorder()
	h.revokeShare(w, r)
	if w.Code != 200 || w.Body.String() != `{"revoked":true}`+"\n" {
		t.Fatalf("status=%d body=%q", w.Code, w.Body.String())
	}
	if _, err := db.Exec(`UPDATE session_shares SET revoked=0`); err != nil {
		t.Fatal(err)
	}
	r.SetPathValue("token", "missing")
	w = httptest.NewRecorder()
	h.revokeShare(w, r)
	if w.Code != 404 {
		t.Fatalf("missing status=%d body=%q", w.Code, w.Body.String())
	}
}

func TestShareMutationsAllowMetadataOnlyDaemonSession(t *testing.T) {
	db := sessionHandlerDB(t)
	if _, err := db.Exec(`
		CREATE TABLE session_shares(token TEXT PRIMARY KEY,session_id TEXT,created_by TEXT,created_at TEXT,expires_at TEXT,revoked INTEGER);
		INSERT INTO session_shares VALUES ('tok','owned','u1','2026-01-01T00:00:00Z',NULL,0);
		`); err != nil {
		t.Fatal(err)
	}
	h := NewExportShareHandler(ExportShareOptions{
		Auth:     sessionHandlerAuth(t, "u1"),
		Database: db,
		Reader:   sessions.NewReader(db, sessions.SQLite),
	})

	create := httptest.NewRequest(http.MethodPost, "/api/sessions/owned/share", nil)
	create.SetPathValue("session_id", "owned")
	createResponse := httptest.NewRecorder()
	h.CreateShareHandler().ServeHTTP(createResponse, create)
	if createResponse.Code != http.StatusOK {
		t.Fatalf("create status=%d body=%s", createResponse.Code, createResponse.Body.String())
	}
	var count int
	if err := db.QueryRow(`SELECT COUNT(*) FROM session_shares`).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 2 {
		t.Fatalf("daemon create did not write share metadata, count=%d", count)
	}

	revoke := httptest.NewRequest(http.MethodDelete, "/api/sessions/owned/share/tok", nil)
	revoke.SetPathValue("session_id", "owned")
	revoke.SetPathValue("token", "tok")
	revokeResponse := httptest.NewRecorder()
	h.RevokeShareHandler().ServeHTTP(revokeResponse, revoke)
	if revokeResponse.Code != http.StatusOK {
		t.Fatalf("revoke status=%d body=%s", revokeResponse.Code, revokeResponse.Body.String())
	}
	var revoked bool
	if err := db.QueryRow(`SELECT revoked FROM session_shares WHERE token='tok'`).Scan(&revoked); err != nil {
		t.Fatal(err)
	}
	if !revoked {
		t.Fatal("daemon revoke did not update share metadata")
	}
}

func TestPublicShareAllowsMetadataOnlyDaemonSession(t *testing.T) {
	db := sessionHandlerDB(t)
	if _, err := db.Exec(`
		CREATE TABLE session_shares(token TEXT PRIMARY KEY,session_id TEXT,created_by TEXT,created_at TEXT,expires_at TEXT,revoked INTEGER);
		INSERT INTO session_shares VALUES ('tok','owned','u1','2026-01-01T00:00:00Z',NULL,0);
		`); err != nil {
		t.Fatal(err)
	}
	called := false
	var loadedSession string
	h := NewExportShareHandler(ExportShareOptions{
		Reader: sessions.NewReader(db, sessions.SQLite),
		LoadSharedTurns: func(_ context.Context, sessionID string) (any, error) {
			called = true
			loadedSession = sessionID
			return []any{map[string]any{"id": "turn-1"}}, nil
		},
	})
	r := httptest.NewRequest(http.MethodGet, "/api/share/tok", nil)
	r.SetPathValue("token", "tok")
	w := httptest.NewRecorder()
	h.PublicShareHandler().ServeHTTP(w, r)
	if w.Code != http.StatusOK || !called || loadedSession != "owned" || w.Body.String() != `[{"id":"turn-1"}]`+"\n" {
		t.Fatalf("daemon public share status=%d called=%v session=%q body=%s", w.Code, called, loadedSession, w.Body.String())
	}
}

func TestPublicShareProjectsRedactedHistoryAndRewritesNestedMedia(t *testing.T) {
	db := sessionHandlerDB(t)
	if _, err := db.Exec(`
		CREATE TABLE session_shares(token TEXT PRIMARY KEY,session_id TEXT,created_by TEXT,created_at TEXT,expires_at TEXT,revoked INTEGER);
		INSERT INTO session_shares VALUES ('tok','owned','u1','2026-01-01T00:00:00Z',NULL,0);
	`); err != nil {
		t.Fatal(err)
	}
	digest := strings.Repeat("a", 64)
	h := NewExportShareHandler(ExportShareOptions{
		Reader: sessions.NewReader(db, sessions.SQLite),
		LoadSharedTurns: func(_ context.Context, sessionID string) (any, error) {
			image := func(id string) map[string]any {
				return map[string]any{"type": "image_url", "image_url": map[string]any{"url": "/api/sessions/" + id + "/media/" + digest}}
			}
			return redactSharedContext([]map[string]any{
				{"id": "private", "kind": "context", "message": map[string]any{"role": "user", "content": "owner-only secret"}},
				{"id": "visible", "kind": "message", "message": map[string]any{"role": "user", "content": []any{image(sessionID), image("someone-else")}}},
			})
		},
		ProjectSharedTurns: func(_ context.Context, entries []map[string]any) ([]projections.TurnProjection, error) {
			return projections.NewBuilder(projections.BuilderOptions{}).ProjectHistory(projections.HistoryInput{Entries: entries, BranchSelected: true})
		},
	})
	r := httptest.NewRequest(http.MethodGet, "/api/share/tok?format=turns", nil)
	r.SetPathValue("token", "tok")
	w := httptest.NewRecorder()
	h.PublicShareHandler().ServeHTTP(w, r)
	body := w.Body.String()
	if w.Code != http.StatusOK || !strings.HasPrefix(body, `{"turns":[`) ||
		!strings.Contains(body, "/api/share/tok/media/"+digest) ||
		!strings.Contains(body, "/api/sessions/someone-else/media/"+digest) ||
		strings.Contains(body, "/api/sessions/owned/media/") || strings.Contains(body, "owner-only secret") {
		t.Fatalf("share status=%d body=%s", w.Code, body)
	}
}

func TestPublicShareChecksWorkspaceVersionBeforeLoading(t *testing.T) {
	db := sessionHandlerDB(t)
	if _, err := db.Exec(`CREATE TABLE session_shares(token TEXT PRIMARY KEY,session_id TEXT,created_by TEXT,created_at TEXT,expires_at TEXT,revoked INTEGER);
		INSERT INTO session_shares VALUES ('tok','owned','u1','2026-01-01T00:00:00Z',NULL,0)`); err != nil {
		t.Fatal(err)
	}
	called := false
	h := NewExportShareHandler(ExportShareOptions{
		Reader: sessions.NewReader(db, sessions.SQLite),
		CheckWorkspaceVersion: func(context.Context, string) error {
			return sessions.ErrWorkspaceVersionTooNew
		},
		LoadSharedTurns: func(context.Context, string) (any, error) {
			called = true
			return nil, nil
		},
	})
	req := httptest.NewRequest(http.MethodGet, "/api/share/tok", nil)
	req.SetPathValue("token", "tok")
	resp := httptest.NewRecorder()
	h.PublicShareHandler().ServeHTTP(resp, req)
	if resp.Code != http.StatusInternalServerError || called {
		t.Fatalf("status=%d called=%v body=%s", resp.Code, called, resp.Body.String())
	}
}

func TestExportMapsUnavailableSourceToServiceUnavailable(t *testing.T) {
	db := sessionHandlerDB(t)
	h := NewExportShareHandler(ExportShareOptions{
		Reader: sessions.NewReader(db, sessions.SQLite),
		ResolveSource: func(context.Context, string) (ExportSource, error) {
			return ExportSource{}, errors.Join(workspace.ErrUserHomeMissing, errors.New("temporary mount outage"))
		},
	})
	req := httptest.NewRequest(http.MethodGet, "/api/sessions/owned/export", nil)
	req.SetPathValue("session_id", "owned")
	resp := httptest.NewRecorder()
	h.export(resp, req)
	if resp.Code != http.StatusServiceUnavailable {
		t.Fatalf("status=%d body=%s", resp.Code, resp.Body.String())
	}
}

func TestExportMapsProjectLookupFailureToServerError(t *testing.T) {
	db := sessionHandlerDB(t)
	h := NewExportShareHandler(ExportShareOptions{
		Reader: sessions.NewReader(db, sessions.SQLite),
		ResolveSource: func(context.Context, string) (ExportSource, error) {
			return ExportSource{}, fmt.Errorf("%w: database connection dropped", errExportProjectLookupUnavailable)
		},
	})
	req := httptest.NewRequest(http.MethodGet, "/api/sessions/owned/export", nil)
	req.SetPathValue("session_id", "owned")
	resp := httptest.NewRecorder()
	h.export(resp, req)
	if resp.Code != http.StatusInternalServerError {
		t.Fatalf("status=%d body=%s", resp.Code, resp.Body.String())
	}
}

func TestExportValidatesProjectSolutionSnapshotBeforeWritingZip(t *testing.T) {
	db := sessionHandlerDB(t)
	if _, err := db.Exec(`UPDATE sessions SET solution_identity_json='{"solution_id":"demo","source_ref":null}', solution_id=NULL WHERE id='owned'`); err != nil {
		t.Fatal(err)
	}

	root := t.TempDir()
	workspaceRoot := filepath.Join(root, "workspace")
	metadataRoot := filepath.Join(root, "metadata")
	snapshotRoot := filepath.Join(metadataRoot, "session-solution")
	skillRoot := filepath.Join(root, "session-skills")
	for _, path := range []string{workspaceRoot, snapshotRoot, skillRoot} {
		if err := os.MkdirAll(path, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	h := NewExportShareHandler(ExportShareOptions{
		Reader: sessions.NewReader(db, sessions.SQLite),
		ResolveSource: func(context.Context, string) (ExportSource, error) {
			return ExportSource{
				Workspace:            workspaceRoot,
				Metadata:             metadataRoot,
				SkillSnapshot:        skillRoot,
				RequireSkillSnapshot: true,
			}, nil
		},
	})
	request := func() (*httptest.ResponseRecorder, error) {
		req := httptest.NewRequest(http.MethodGet, "/api/sessions/owned/export", nil)
		req.SetPathValue("session_id", "owned")
		response := httptest.NewRecorder()
		h.export(response, req)
		return response, nil
	}

	response, _ := request()
	if response.Code != http.StatusBadRequest {
		t.Fatalf("missing manifest status=%d body=%s", response.Code, response.Body.String())
	}

	if err := os.WriteFile(filepath.Join(snapshotRoot, "solution.yaml"), []byte(`id: demo
name: Demo
manifest_version: 3
version: 0.1.0
layout_type: default
roles:
  - default
`), 0o600); err != nil {
		t.Fatal(err)
	}
	response, _ = request()
	if response.Code != http.StatusBadRequest {
		t.Fatalf("missing role status=%d body=%s", response.Code, response.Body.String())
	}

	roleRoot := filepath.Join(snapshotRoot, "roles", "default")
	if err := os.MkdirAll(roleRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(roleRoot, "role.yaml"), []byte(`id: default
name: Default
version: 0.1.0
local_skills:
  - local
imported_skills: []
`), 0o600); err != nil {
		t.Fatal(err)
	}
	response, _ = request()
	if response.Code != http.StatusBadRequest {
		t.Fatalf("missing local skill source status=%d body=%s", response.Code, response.Body.String())
	}

	if err := os.MkdirAll(filepath.Join(snapshotRoot, "skills", "local"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(snapshotRoot, "skills", "local", "SKILL.md"), []byte("# local"), 0o600); err != nil {
		t.Fatal(err)
	}
	response, _ = request()
	if response.Code != http.StatusBadRequest {
		t.Fatalf("missing runtime skill status=%d body=%s", response.Code, response.Body.String())
	}

	if err := os.MkdirAll(filepath.Join(skillRoot, "local"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(skillRoot, "local", "SKILL.md"), []byte("# local"), 0o600); err != nil {
		t.Fatal(err)
	}
	response, _ = request()
	if response.Code != http.StatusOK {
		t.Fatalf("valid snapshot status=%d body=%s", response.Code, response.Body.String())
	}
	archive, err := zip.NewReader(bytes.NewReader(response.Body.Bytes()), int64(response.Body.Len()))
	if err != nil || len(archive.File) == 0 {
		t.Fatalf("valid snapshot export is not a readable zip: err=%v", err)
	}
}

func TestExportAllowsBuiltinProjectWithoutPersistedSolutionSnapshot(t *testing.T) {
	db := sessionHandlerDB(t)
	if _, err := db.Exec(`UPDATE sessions SET solution_identity_json='{"solution_id":"night_build","source_ref":{"name":"night_build","source":"builtin"}}', solution_id=NULL, biz_role_id='default' WHERE id='owned'`); err != nil {
		t.Fatal(err)
	}

	root := t.TempDir()
	workspaceRoot := filepath.Join(root, "workspace")
	metadataRoot := filepath.Join(root, "metadata")
	skillRoot := filepath.Join(root, "session-skills", "night_build")
	for _, path := range []string{workspaceRoot, metadataRoot, skillRoot} {
		if err := os.MkdirAll(path, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(workspaceRoot, "notes.txt"), []byte("ok"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(skillRoot, "SKILL.md"), []byte("# night-build"), 0o600); err != nil {
		t.Fatal(err)
	}
	h := NewExportShareHandler(ExportShareOptions{
		Reader: sessions.NewReader(db, sessions.SQLite),
		ResolveSource: func(context.Context, string) (ExportSource, error) {
			return ExportSource{
				Workspace:            workspaceRoot,
				Metadata:             metadataRoot,
				SkillSnapshot:        filepath.Dir(skillRoot),
				RequireSkillSnapshot: true,
			}, nil
		},
	})
	req := httptest.NewRequest(http.MethodGet, "/api/sessions/owned/export", nil)
	req.SetPathValue("session_id", "owned")
	resp := httptest.NewRecorder()
	h.export(resp, req)
	if resp.Code != http.StatusBadRequest {
		t.Fatalf("builtin project export without provenance status=%d body=%s", resp.Code, resp.Body.String())
	}
	if err := os.WriteFile(filepath.Join(filepath.Dir(skillRoot), ".sources.json"), []byte(`{
  "version": 1,
  "synced_from_sources": [],
  "solution_managed_skills": [],
  "builtin_solution_generation": {
    "solution_id": "night_build",
    "solution_version": "0.1.0",
    "role_id": "default",
    "role_version": "0.1.0"
  }
}`), 0o600); err != nil {
		t.Fatal(err)
	}
	req = httptest.NewRequest(http.MethodGet, "/api/sessions/owned/export", nil)
	req.SetPathValue("session_id", "owned")
	resp = httptest.NewRecorder()
	h.export(resp, req)
	if resp.Code != http.StatusOK {
		t.Fatalf("builtin project export status=%d body=%s", resp.Code, resp.Body.String())
	}
	archive, err := zip.NewReader(bytes.NewReader(resp.Body.Bytes()), int64(resp.Body.Len()))
	if err != nil || len(archive.File) == 0 {
		t.Fatalf("builtin project export is not a readable zip: err=%v", err)
	}
	metadataFound := false
	for _, file := range archive.File {
		if file.Name != "owned/session_metadata.json" {
			continue
		}
		metadataFound = true
		reader, err := file.Open()
		if err != nil {
			t.Fatal(err)
		}
		var metadata map[string]any
		err = json.NewDecoder(reader).Decode(&metadata)
		reader.Close()
		if err != nil || metadata["solution_id"] != "night_build" {
			t.Fatalf("exported Solution identity=%v err=%v", metadata, err)
		}
		if _, exists := metadata["template_id"]; exists {
			t.Fatal("export still contains retired template identity")
		}
	}
	if !metadataFound {
		t.Fatal("exported session metadata is missing")
	}
	if err := os.WriteFile(filepath.Join(filepath.Dir(skillRoot), ".sources.json"), []byte(`{
  "version": 1,
  "synced_from_sources": [],
  "solution_managed_skills": [],
  "builtin_solution_generation": {
    "solution_id": "night_build",
    "solution_version": "0.0.0",
    "role_id": "default",
    "role_version": "0.1.0"
  }
}`), 0o600); err != nil {
		t.Fatal(err)
	}
	resp = httptest.NewRecorder()
	h.export(resp, req)
	if resp.Code != http.StatusOK {
		t.Fatalf("stale builtin generation status=%d body=%s", resp.Code, resp.Body.String())
	}
	for name, manifest := range map[string]string{
		"missing declared managed skill": `{
  "version": 1,
  "synced_from_sources": [],
  "solution_managed_skills": ["night_build/missing"],
  "builtin_solution_generation": {
    "solution_id": "night_build",
    "solution_version": "0.1.0",
    "role_id": "default",
    "role_version": "0.1.0"
  }
}`,
		"role mismatch": `{
  "version": 1,
  "synced_from_sources": [],
  "solution_managed_skills": [],
  "builtin_solution_generation": {
    "solution_id": "night_build",
    "solution_version": "0.1.0",
    "role_id": "reviewer",
    "role_version": "0.1.0"
  }
}`,
	} {
		if err := os.WriteFile(filepath.Join(filepath.Dir(skillRoot), ".sources.json"), []byte(manifest), 0o600); err != nil {
			t.Fatal(err)
		}
		resp = httptest.NewRecorder()
		h.export(resp, req)
		if resp.Code != http.StatusBadRequest {
			t.Fatalf("%s: status=%d body=%s", name, resp.Code, resp.Body.String())
		}
	}
}

func TestCollectExportFilesRejectsReservedWorkspaceName(t *testing.T) {
	root := t.TempDir()
	os.Mkdir(filepath.Join(root, ".blade"), 0o700)
	os.WriteFile(filepath.Join(root, ".blade", "user-data"), []byte("x"), 0o600)
	if _, err := collectExportFiles("s1", ExportSource{Workspace: root}); err == nil {
		t.Fatal("expected reserved-name rejection")
	}
}

func TestCollectExportFilesRejectsReservedBladeFile(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, ".blade"), []byte("user data"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := collectExportFiles("s1", ExportSource{Workspace: root}); err == nil {
		t.Fatal("expected reserved-file rejection")
	}
}

func TestWalkExportRootRequiredRejectsIgnoredDirectory(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "node_modules"), 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := walkExportRoot(root, "s1/.blade", true, false, nil); err == nil {
		t.Fatal("expected required ignored-directory rejection")
	}
}

func TestWalkExportRootRequiredRejectsSymlink(t *testing.T) {
	root := t.TempDir()
	target := filepath.Join(root, "target")
	os.WriteFile(target, []byte("x"), 0o600)
	link := filepath.Join(root, "link")
	if err := os.Symlink(target, link); err != nil {
		t.Skip("symlinks unavailable")
	}
	if _, err := walkExportRoot(root, "s1/.blade", true, false, nil); err == nil {
		t.Fatal("expected symlink rejection")
	}
}

func TestWriteExportFileProducesReadableZip(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "a.txt")
	os.WriteFile(path, []byte("hello"), 0o600)
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	if err := writeExportFile(zw, "s1/a.txt", path); err != nil {
		t.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	zr, err := zip.NewReader(bytes.NewReader(buf.Bytes()), int64(buf.Len()))
	if err != nil {
		t.Fatal(err)
	}
	if len(zr.File) != 1 {
		t.Fatalf("entries=%d", len(zr.File))
	}
	r, err := zr.File[0].Open()
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	b, err := io.ReadAll(r)
	if err != nil {
		t.Fatal(err)
	}
	if string(b) != "hello" {
		t.Fatalf("content=%q", b)
	}
}
