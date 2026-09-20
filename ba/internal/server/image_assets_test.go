package server

import (
	"context"
	"database/sql"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
)

func TestMessageImageAuthorizationAndRevalidation(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") == "Bearer owner" {
			w.Write([]byte(`{"user_id":"owner"}`))
		} else {
			w.Write([]byte(`{"user_id":"other"}`))
		}
	}))
	defer upstream.Close()
	client, err := auth.NewClient(upstream.URL, upstream.Client(), 0)
	if err != nil {
		t.Fatal(err)
	}
	database, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	if _, err = database.Exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY,user_id TEXT,shared BOOLEAN);INSERT INTO sessions VALUES('s1','owner',0)`); err != nil {
		t.Fatal(err)
	}
	workspace := t.TempDir()
	dir := filepath.Join(workspace, "s1", ".blade", "history", "media")
	os.MkdirAll(dir, 0700)
	asset := strings.Repeat("a", 64)
	// An untrusted image MIME declaration must not turn this origin into an HTML host.
	os.WriteFile(filepath.Join(dir, asset), []byte("<html><script>alert(1)</script></html>"), 0600)
	handler, err := NewHistoryHandler(staticHistoryLoader{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	handler.WithReadableSessionAuth(client, database)
	call := func(token, etag string) *httptest.ResponseRecorder {
		req := httptest.NewRequest("GET", "/api/sessions/s1/media/"+asset, nil)
		req.SetPathValue("session_id", "s1")
		req.SetPathValue("asset_id", asset)
		req.Header.Set("Authorization", "Bearer "+token)
		if etag != "" {
			req.Header.Set("If-None-Match", etag)
		}
		response := httptest.NewRecorder()
		handler.ImagesHandler(workspace).ServeHTTP(response, req)
		return response
	}
	owner := call("owner", "")
	if owner.Code != 200 {
		t.Fatal(owner.Code, owner.Body.String())
	}
	if owner.Header().Get("Content-Type") != "application/octet-stream" || !strings.HasPrefix(owner.Header().Get("Content-Disposition"), "attachment") {
		t.Fatal(owner.Header())
	}
	etag := owner.Header().Get("ETag")
	if etag == "" {
		t.Fatal("missing cache validator")
	}
	if response := call("owner", etag); response.Code != 304 || response.Body.Len() != 0 {
		t.Fatal(response.Code, response.Body.String())
	}
	if response := call("other", etag); response.Code == 200 || response.Code == 304 {
		t.Fatal("cache bypassed authorization", response.Code)
	}
}

func TestSharedImagesUseLiveTokenAndCannotSelectAnotherSession(t *testing.T) {
	db := sessionHandlerDB(t)
	_, err := db.Exec(`CREATE TABLE session_shares(token TEXT PRIMARY KEY,session_id TEXT,created_by TEXT,created_at TEXT,expires_at TEXT,revoked INTEGER);
        INSERT INTO session_shares VALUES ('tok','owned','u1','2026-01-01T00:00:00Z',NULL,0);
        INSERT INTO session_shares VALUES ('expired','owned','u1','2026-01-01T00:00:00Z','2020-01-01T00:00:00Z',0)`)
	if err != nil {
		t.Fatal(err)
	}
	workspace := t.TempDir()
	asset := strings.Repeat("b", 64)
	for _, id := range []string{"owned", "other"} {
		dir := filepath.Join(workspace, id, ".blade", "history", "media")
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, asset), []byte(id), 0600); err != nil {
			t.Fatal(err)
		}
	}
	h := NewExportShareHandler(ExportShareOptions{
		Reader: sessions.NewReader(db, sessions.SQLite),
		LoadSharedTurns: func(_ context.Context, id string) (any, error) {
			return []any{map[string]any{"type": "image_url", "image_url": map[string]any{"url": "/api/sessions/" + id + "/media/" + asset}}}, nil
		},
	})
	share := httptest.NewRequest("GET", "/api/share/tok", nil)
	share.SetPathValue("token", "tok")
	response := httptest.NewRecorder()
	h.PublicShareHandler().ServeHTTP(response, share)
	if response.Code != 200 || !strings.Contains(response.Body.String(), "/api/share/tok/media/"+asset) {
		t.Fatal(response.Code, response.Body.String())
	}
	call := func(token, etag string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", "/api/share/"+token+"/media/"+asset, nil)
		r.SetPathValue("token", token)
		r.SetPathValue("asset_id", asset)
		r.SetPathValue("session_id", "other") // Must be ignored in favor of the token's session.
		r.Header.Set("If-None-Match", etag)
		w := httptest.NewRecorder()
		h.PublicImagesHandler(workspace).ServeHTTP(w, r)
		return w
	}
	image := call("tok", "")
	if image.Code != 200 || image.Body.String() != "owned" {
		t.Fatal(image.Code, image.Body.String())
	}
	etag := image.Header().Get("ETag")
	if w := call("missing", ""); w.Code != 404 {
		t.Fatal(w.Code)
	}
	if w := call("expired", ""); w.Code != 410 {
		t.Fatal(w.Code)
	}
	if _, err := db.Exec(`UPDATE session_shares SET revoked=1 WHERE token='tok'`); err != nil {
		t.Fatal(err)
	}
	if w := call("tok", etag); w.Code != 410 {
		t.Fatal("revocation bypassed by cache", w.Code)
	}
}
