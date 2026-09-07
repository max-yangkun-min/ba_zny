package server

import (
	"archive/zip"
	"bytes"
	"database/sql"
	"io"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	_ "modernc.org/sqlite"
)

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
