package topicassets

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/workspace"
	_ "github.com/jackc/pgx/v5/stdlib"
	_ "modernc.org/sqlite"
)

const fixtureSchema = `
 CREATE TABLE chat_groups(id TEXT PRIMARY KEY, user_id TEXT NOT NULL);
 CREATE TABLE users(id TEXT PRIMARY KEY, username TEXT NOT NULL, display_name TEXT);
 CREATE TABLE chat_group_member(group_id TEXT REFERENCES chat_groups(id) ON DELETE CASCADE,user_id TEXT,role TEXT,PRIMARY KEY(group_id,user_id));
 CREATE TABLE chat_group_asset(group_id TEXT REFERENCES chat_groups(id) ON DELETE CASCADE,path TEXT,size INTEGER NOT NULL,sha256 TEXT NOT NULL,submitted_by TEXT NOT NULL,session_id TEXT,message TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(group_id,path));
 CREATE TABLE sessions(id TEXT PRIMARY KEY,user_id TEXT,chat_group_id TEXT);
 CREATE TABLE session_runtime(session_id TEXT PRIMARY KEY,runtime_type TEXT);
 INSERT INTO chat_groups VALUES('topic','creator');
 INSERT INTO users VALUES('owner','owner_login','所有者'),('editor','editor_login','编辑者'),('viewer','viewer_login',NULL);
 INSERT INTO chat_group_member VALUES('topic','owner','owner'),('topic','editor','editor'),('topic','viewer','viewer');
 INSERT INTO sessions VALUES('session','editor','topic'),('other-session','owner','topic'),('ungrouped','editor',NULL),('desktop','editor','topic'),('unbound','editor','topic');
 INSERT INTO session_runtime VALUES('session','sandbox'),('other-session','sandbox'),('ungrouped','sandbox'),('desktop','daemon');
`

func fixture(t *testing.T) *Store {
	t.Helper()
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { db.Close() })
	if _, err = db.Exec("PRAGMA foreign_keys=ON;" + fixtureSchema); err != nil {
		t.Fatal(err)
	}
	return NewStore(db, false, t.TempDir())
}
func mustPut(t *testing.T, s *Store, name, text, user string) Entry {
	t.Helper()
	e, err := s.Put(context.Background(), "topic", user, name, "说明", nil, strings.NewReader(text))
	if err != nil {
		t.Fatal(err)
	}
	return e
}
func content(t *testing.T, s *Store, name string) string {
	t.Helper()
	file, _, err := s.Open(context.Background(), "topic", "viewer", name)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	data, err := io.ReadAll(file)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}
func checkCRUD(t *testing.T, s *Store) {
	t.Helper()
	ctx := context.Background()
	if _, err := s.Mkdir(ctx, "topic", "editor", "empty/nested"); err != nil {
		t.Fatal(err)
	}
	first := mustPut(t, s, "docs/report.txt", "first", "editor")
	if first.Size != 5 || first.SubmittedByName != "编辑者" || len(first.SHA256) != 64 {
		t.Fatalf("first=%+v", first)
	}
	second := mustPut(t, s, "docs/report.txt", "second version", "owner")
	if second.Size != 14 || second.SubmittedBy != "owner" || second.UpdatedAt == "" || second.SHA256 == first.SHA256 {
		t.Fatalf("overwrite=%+v", second)
	}
	if got := content(t, s, "docs/report.txt"); got != "second version" {
		t.Fatal(got)
	}
	entries, err := s.List(ctx, "topic", "viewer")
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 4 {
		t.Fatalf("entries=%+v", entries)
	}
	if !errors.Is(s.Delete(ctx, "topic", "editor", "docs"), ErrNotEmpty) {
		t.Fatal("deleted populated dir")
	}
	if err = s.Delete(ctx, "topic", "editor", "docs/report.txt"); err != nil {
		t.Fatal(err)
	}
	if err = s.Delete(ctx, "topic", "editor", "docs"); err != nil {
		t.Fatal(err)
	}
	if _, _, err = s.Open(ctx, "topic", "owner", "docs/report.txt"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("deleted=%v", err)
	}
}
func TestAssetCRUDMetadataAndEmptyDirectories(t *testing.T) { checkCRUD(t, fixture(t)) }
func TestPostgresAssetCRUD(t *testing.T) {
	raw := os.Getenv("BLADE_TEST_POSTGRES_URL")
	if raw == "" {
		t.Skip("set BLADE_TEST_POSTGRES_URL for PostgreSQL integration")
	}
	admin, err := sql.Open("pgx", raw)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close()
	schema := fmt.Sprintf("topic_assets_%d", time.Now().UnixNano())
	if _, err = admin.Exec(`CREATE SCHEMA ` + schema); err != nil {
		t.Fatal(err)
	}
	defer admin.Exec(`DROP SCHEMA ` + schema + ` CASCADE`)
	parsed, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	query := parsed.Query()
	query.Set("search_path", schema)
	parsed.RawQuery = query.Encode()
	db, err := sql.Open("pgx", parsed.String())
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err = db.Exec(fixtureSchema); err != nil {
		t.Fatal(err)
	}
	store := NewStore(db, true, t.TempDir())
	checkCRUD(t, store)
	checkMemberRemovalLock(t, store)
}
func TestRolesAndSessionBindingAreFresh(t *testing.T) {
	s := fixture(t)
	ctx := context.Background()
	mustPut(t, s, "a.txt", "a", "owner")
	for _, user := range []string{"outsider", "creator"} {
		if _, err := s.List(ctx, "topic", user); !errors.Is(err, ErrNotFound) {
			t.Fatalf("list %s=%v", user, err)
		}
		if _, err := s.Put(ctx, "topic", user, "a.txt", "", nil, strings.NewReader("b")); !errors.Is(err, ErrNotFound) {
			t.Fatalf("put %s=%v", user, err)
		}
	}
	if _, err := s.Put(ctx, "topic", "viewer", "a.txt", "", nil, strings.NewReader("b")); !errors.Is(err, ErrReadOnly) {
		t.Fatal(err)
	}
	if err := s.Delete(ctx, "topic", "viewer", "a.txt"); !errors.Is(err, ErrReadOnly) {
		t.Fatal(err)
	}
	if _, err := s.ResolveSession(ctx, "other-session", "editor", "viewer"); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	if _, err := s.ResolveSession(ctx, "ungrouped", "editor", "viewer"); !errors.Is(err, ErrNoTopic) {
		t.Fatal(err)
	}
	for _, session := range []string{"desktop", "unbound"} {
		if _, err := s.ResolveSession(ctx, session, "editor", "viewer"); !errors.Is(err, ErrSandboxOnly) {
			t.Fatal(session, err)
		}
	}
	if _, err := s.ResolveSession(ctx, "session", "editor", "editor"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.DB.Exec(`UPDATE chat_group_member SET role='viewer' WHERE user_id='editor'`); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ResolveSession(ctx, "session", "editor", "editor"); !errors.Is(err, ErrReadOnly) {
		t.Fatal(err)
	}
	if _, err := s.ResolveSession(ctx, "session", "editor", "viewer"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.DB.Exec(`DELETE FROM chat_group_member WHERE user_id='editor'`); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ResolveSession(ctx, "session", "editor", "viewer"); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
}
func TestPaths(t *testing.T) {
	for _, value := range []string{"", "/abs", "..", "a/../b", "a/./b", "a//b", "a/", "a\\b", "C:/a", "a\x00b", "x\nb", "x\u0085b", strings.Repeat("x", 256), strings.Repeat("a/", 16) + "a", ".topic-hidden/a", string([]byte{0xff})} {
		if !errors.Is(ValidatePath(value), ErrInvalidPath) {
			t.Fatalf("accepted %q", value)
		}
	}
	for _, value := range []string{"文档/报告.txt", ".gitignore", "some .. name/report", "space name/日程.md"} {
		if err := ValidatePath(value); err != nil {
			t.Fatalf("rejected %q: %v", value, err)
		}
	}
}
func TestAssetRejectsRootAndDescendantSymlinks(t *testing.T) {
	for _, segment := range []string{"topics", "topics/topic", "topics/topic/files", "topics/topic/files/docs"} {
		t.Run(segment, func(t *testing.T) {
			s := fixture(t)
			external := t.TempDir()
			target := filepath.Join(s.Files.Root, filepath.FromSlash(segment))
			if err := os.MkdirAll(filepath.Dir(target), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(external, target); err != nil {
				t.Skip(err)
			}
			_, err := s.Put(context.Background(), "topic", "editor", "docs/file.txt", "", nil, strings.NewReader("secret"))
			if err == nil {
				t.Fatal("symlink write accepted")
			}
			if files, _ := os.ReadDir(external); len(files) != 0 {
				t.Fatalf("external changed: %v", files)
			}
		})
	}
	s := fixture(t)
	mustPut(t, s, "real", "safe", "editor")
	mustPut(t, s, "link", "old", "editor")
	target := filepath.Join(s.Files.Root, "topics/topic/files/link")
	os.Remove(target)
	if err := os.Symlink("real", target); err != nil {
		t.Skip(err)
	}
	if _, _, err := s.Open(context.Background(), "topic", "viewer", "link"); !errors.Is(err, workspace.ErrSymlink) {
		t.Fatalf("read=%v", err)
	}
	if err := s.Delete(context.Background(), "topic", "editor", "link"); !errors.Is(err, workspace.ErrSymlink) {
		t.Fatalf("delete=%v", err)
	}
	if _, err := s.List(context.Background(), "topic", "viewer"); !errors.Is(err, workspace.ErrSymlink) {
		t.Fatalf("list=%v", err)
	}
}
func TestFailedMetadataRestoresPreviousFile(t *testing.T) {
	s := fixture(t)
	mustPut(t, s, "a.txt", "old", "editor")
	ctx := context.Background()
	_, err := s.DB.Exec(`CREATE TRIGGER reject_asset BEFORE INSERT ON chat_group_asset WHEN NEW.message='fail' BEGIN SELECT RAISE(ABORT,'injected'); END`)
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"a.txt", "new.txt"} {
		if _, err = s.Put(ctx, "topic", "editor", name, "fail", nil, strings.NewReader("new")); err == nil {
			t.Fatal("expected SQL error")
		}
	}
	if got := content(t, s, "a.txt"); got != "old" {
		t.Fatal(got)
	}
	if _, err = os.Stat(filepath.Join(s.Files.Root, "topics/topic/files/new.txt")); !os.IsNotExist(err) {
		t.Fatalf("orphan after failed insert: %v", err)
	}
	_, err = s.DB.Exec(`CREATE TRIGGER reject_delete BEFORE DELETE ON chat_group_asset BEGIN SELECT RAISE(ABORT,'injected'); END`)
	if err != nil {
		t.Fatal(err)
	}
	if err = s.Delete(ctx, "topic", "editor", "a.txt"); err == nil {
		t.Fatal("expected SQL error")
	}
	if got := content(t, s, "a.txt"); got != "old" {
		t.Fatal(got)
	}
}
func TestOverflowAndInterruptedWriteKeepOriginal(t *testing.T) {
	s := fixture(t)
	mustPut(t, s, "a", "old", "editor")
	// Exercise the exact streaming guard without allocating a 100MB payload.
	input := &boundedReader{source: bytes.NewReader([]byte("12345")), remaining: 4}
	if _, err := s.Put(context.Background(), "topic", "editor", "a", "", nil, input); !errors.Is(err, ErrTooLarge) {
		t.Fatal(err)
	}
	if got := content(t, s, "a"); got != "old" {
		t.Fatal(got)
	}
	session := "session"
	s.DB.Exec(`UPDATE sessions SET chat_group_id=NULL WHERE id='session'`)
	if _, err := s.Put(context.Background(), "topic", "editor", "a", "", &session, strings.NewReader("new")); !errors.Is(err, ErrNoTopic) {
		t.Fatal(err)
	}
	s.DB.Exec(`DELETE FROM chat_groups WHERE id='topic'`)
	if _, err := s.Put(context.Background(), "topic", "editor", "a", "", nil, strings.NewReader("new")); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
}
func TestPostgresBindings(t *testing.T) {
	s := &Store{PostgreSQL: true}
	if got := s.query(`SELECT role FROM chat_group_member WHERE group_id=? AND user_id=?`); got != `SELECT role FROM chat_group_member WHERE group_id=$1 AND user_id=$2` {
		t.Fatal(got)
	}
}

type zeroReader struct{}

func (zeroReader) Read(p []byte) (int, error) { clear(p); return len(p), nil }
func TestActualFileSizeLimit(t *testing.T) {
	s := fixture(t)
	_, err := s.Put(context.Background(), "topic", "editor", "large.bin", "", nil, io.LimitReader(zeroReader{}, MaxFileSize+1))
	if !errors.Is(err, ErrTooLarge) {
		t.Fatalf("oversize=%v", err)
	}
	if _, err = os.Stat(filepath.Join(s.Files.Root, "topics/topic/files/large.bin")); !os.IsNotExist(err) {
		t.Fatalf("oversize published: %v", err)
	}
	var count int
	s.DB.QueryRow(`SELECT COUNT(*) FROM chat_group_asset`).Scan(&count)
	if count != 0 {
		t.Fatal("oversize metadata published")
	}
}

func TestOpenPinsVersionWhileOverwriteProceeds(t *testing.T) {
	s := fixture(t)
	mustPut(t, s, "report.txt", "old content", "editor")
	file, entry, err := s.Open(context.Background(), "topic", "viewer", "report.txt")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	mustPut(t, s, "report.txt", "new version", "owner")
	data, err := io.ReadAll(file)
	if err != nil || string(data) != "old content" || entry.SubmittedBy != "editor" {
		t.Fatalf("mixed snapshot: %s %+v %v", data, entry, err)
	}
}
func TestWriterRechecksRoleAfterOtherStoreRemovesMember(t *testing.T) {
	checkMemberRemovalLock(t, fixture(t))
}
func checkMemberRemovalLock(t *testing.T, s *Store) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	tx, err := s.lockWrite(ctx, "topic", "owner", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if _, err = tx.Exec(`DELETE FROM chat_group_member WHERE user_id='editor'`); err != nil {
		t.Fatal(err)
	}
	other := NewStore(s.DB, s.PostgreSQL, s.Files.Root)
	result := make(chan error, 1)
	go func() {
		_, err := other.Put(ctx, "topic", "editor", "report.txt", "", nil, strings.NewReader("no longer allowed"))
		result <- err
	}()
	if err = tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if err = <-result; !errors.Is(err, ErrNotFound) {
		t.Fatalf("stale role accepted: %v", err)
	}
}
