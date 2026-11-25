package sessions

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	_ "modernc.org/sqlite"
)

type storageActivityMap map[string]bool

func (m storageActivityMap) ActiveSessions(context.Context, []string) (map[string]bool, error) {
	return m, nil
}

func storageFixture(t *testing.T) StorageGovernance {
	t.Helper()
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	if _, err := db.Exec(`
CREATE TABLE sessions(id TEXT PRIMARY KEY, intent TEXT, user_id TEXT, updated_at TEXT, status TEXT);
CREATE TABLE users(id TEXT, username TEXT, display_name TEXT);
CREATE TABLE session_history_projection(session_id TEXT);
INSERT INTO users VALUES ('a','alice','Alice'), ('b','bob','');`); err != nil {
		t.Fatal(err)
	}
	return StorageGovernance{DB: db, Workspace: t.TempDir(), Activity: storageActivityMap{"busy": true}}
}

func storageHistory(t *testing.T, store StorageGovernance, id string, data []byte) string {
	t.Helper()
	if _, err := store.DB.Exec(`INSERT INTO sessions(id,intent,user_id,updated_at,status) VALUES(?, '', 'a', '', 'created') ON CONFLICT(id) DO NOTHING`, id); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(store.Workspace, id)
	for _, name := range []string{"workspace", ".blade/history"} {
		if err := os.MkdirAll(filepath.Join(dir, name), 0700); err != nil {
			t.Fatal(err)
		}
	}
	path := filepath.Join(dir, ".blade/history/session.jsonl")
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestStorageScanUsesOnlyFileMetadata(t *testing.T) {
	store := storageFixture(t)
	now := time.Now().UTC()
	for _, row := range []struct {
		id, owner string
		age       int
		size      int64
	}{{"old", "a", 45, 12 << 20}, {"busy", "a", 1, 24 << 20}, {"small", "a", 45, 2 << 20}, {"other", "b", 45, 16 << 20}} {
		if _, err := store.DB.Exec(`INSERT INTO sessions VALUES (?, ?, ?, ?, ?)`, row.id, "title "+row.id, row.owner, now.AddDate(0, 0, -row.age).Format(time.RFC3339Nano), "created"); err != nil {
			t.Fatal(err)
		}
		// Deliberately invalid and sparse. Its contents have no bearing on a scan.
		path := storageHistory(t, store, row.id, []byte("not JSON"))
		if err := os.Truncate(path, row.size); err != nil {
			t.Fatal(err)
		}
	}
	dir := filepath.Join(store.Workspace, "old", ".blade", "history")
	if err := os.Mkdir(filepath.Join(dir, "media"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "media", "image"), []byte("file"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(store.Workspace, "other"), filepath.Join(dir, "shared")); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	scan, err := store.Scan(ctx, StorageFilter{MinBytes: 10 << 20, UserID: "a", InactiveDays: 30, OnlyLegacy: true, Limit: 10})
	if err != nil || len(scan.Items) != 1 {
		t.Fatalf("scan: %+v %v", scan, err)
	}
	item := scan.Items[0]
	if item.ID != "old" || item.UserName != "Alice" || item.MediaBytes != 4 || item.TotalBytes != (12<<20)+4 || !item.Legacy ||
		scan.Summary.Scanned != 4 || scan.Summary.Matched != 1 || scan.Summary.TotalBytes != (54<<20)+4 || scan.Summary.MatchedBytes != item.TotalBytes {
		t.Fatalf("unexpected scan: %+v", scan)
	}
	scan, err = store.Scan(ctx, StorageFilter{Limit: 1})
	if err != nil || len(scan.Items) != 1 || scan.Items[0].ID != "busy" || !scan.Items[0].Running ||
		scan.Summary.Matched != 4 || scan.Summary.RunningMatched != 1 {
		t.Fatalf("limited scan: %+v %v", scan, err)
	}
}

func TestStorageCompactPreservesHistoryAndMeasuresSidecars(t *testing.T) {
	store := storageFixture(t)
	ctx := context.Background()
	output := strings.Repeat("工具输出\n", 2400)
	prompt := strings.Repeat("system prompt ", 1800)
	spec := `{"system_prompt":` + string(mustStorageJSON(t, prompt)) + `,"custom":9223372036854775807}`
	image := "data:image/png;base64," + base64.StdEncoding.EncodeToString([]byte("image bytes"))
	var journal bytes.Buffer
	control := `{"kind":"custom_control","log_seq":2,"unknown":{"value":9223372036854775807}}` + "\n"
	journal.WriteString("{\"kind\":\"session_header\",\"id\":\"root\"}\n")
	journal.WriteString(control)
	for i := range 3 {
		for _, record := range []Entry{
			{Kind: "run_start", LogSeq: uint64(3 + i*2), Extra: map[string]json.RawMessage{"run_spec": json.RawMessage(spec)}},
			{Kind: "message", LogSeq: uint64(4 + i*2), ID: "tool", ParentID: "root", Message: mustStorageJSON(t, map[string]any{"role": "tool", "content": output})},
		} {
			journal.Write(mustStorageJSON(t, record))
			journal.WriteByte('\n')
		}
	}
	journal.Write(mustStorageJSON(t, Entry{Kind: "message", LogSeq: 9, ID: "image", ParentID: "root",
		Message: mustStorageJSON(t, map[string]any{"role": "user", "content": []any{
			map[string]any{"type": "image_url", "image_url": map[string]string{"url": image}},
		}})}))
	journal.WriteByte('\n')
	path := storageHistory(t, store, "old", journal.Bytes())
	if _, err := store.DB.Exec("INSERT INTO session_history_projection VALUES ('old')"); err != nil {
		t.Fatal(err)
	}
	before, err := store.Size(ctx, "old")
	if err != nil {
		t.Fatal(err)
	}
	measuredBefore, measuredAfter, err := store.Compact(ctx, "old")
	if err != nil {
		t.Fatal(err)
	}
	after, err := store.Size(ctx, "old")
	if err != nil || measuredBefore != before.TotalBytes || measuredAfter != after.TotalBytes || before.TotalBytes <= after.TotalBytes || after.ToolResultsBytes != int64(len(output)) || after.RunSpecFieldsBytes == 0 || after.MediaBytes != 11 {
		t.Fatalf("before=%+v after=%+v error=%v", before, after, err)
	}
	raw, err := os.ReadFile(path)
	if err != nil || !bytes.Contains(raw, []byte(control)) {
		t.Fatalf("changed control record: %v", err)
	}
	entries, err := ReadFrom(bytes.NewReader(raw))
	if err != nil || len(entries) != 9 {
		t.Fatalf("read compacted: %d %v", len(entries), err)
	}
	for i, entry := range entries {
		if entry.LogSeq != uint64(i+1) {
			t.Fatalf("changed log_seq at line %d: %+v", i+1, entry)
		}
		if entry.Kind == "run_start" {
			resolved, err := ResolveRunSpec(store.Workspace, "old", entry)
			if err != nil || !bytes.Contains(resolved, mustStorageJSON(t, prompt)) || !bytes.Contains(resolved, []byte("9223372036854775807")) {
				t.Fatalf("frozen spec did not roundtrip: %v", err)
			}
		}
		if entry.ID == "tool" && (entry.ParentID != "root" || !bytes.Contains(entry.Message, []byte("__FILE__:"))) {
			t.Fatalf("tool result did not roundtrip: %+v", entry)
		}
	}
	var count int
	if err := store.DB.QueryRow("SELECT COUNT(*) FROM session_history_projection").Scan(&count); err != nil || count != 0 {
		t.Fatalf("projection not invalidated: %d %v", count, err)
	}
	if _, _, err := store.Compact(ctx, "old"); err != nil {
		t.Fatal(err)
	}
	repeat, err := store.Size(ctx, "old")
	if err != nil || repeat != after {
		t.Fatalf("repeat changed storage: %+v %v", repeat, err)
	}
}

func TestStorageCompactLeavesInvalidOrBusyHistoryUntouched(t *testing.T) {
	store := storageFixture(t)
	ctx := context.Background()
	data := []byte("{\"kind\":\"run_start\",\"run_spec\":{\"system_prompt\":\"prompt\"}}\n{\"broken\":")
	path := storageHistory(t, store, "old", data)
	if _, _, err := store.Compact(ctx, "old"); err == nil {
		t.Fatal("expected invalid tail to reject compaction")
	}
	if after, err := os.ReadFile(path); err != nil || !bytes.Equal(after, data) {
		t.Fatalf("original was modified: %v %q", err, after)
	}
	if temp, _ := filepath.Glob(filepath.Join(filepath.Dir(path), ".storage-compact-*")); len(temp) > 0 {
		t.Fatalf("temporary files left behind: %v", temp)
	}
	guard, err := TryHistoryGuard(store.Workspace, "old")
	if err != nil {
		t.Fatal(err)
	}
	defer guard.Close()
	if _, _, err := store.Compact(ctx, "old"); !errors.Is(err, ErrHistoryBusy) {
		t.Fatalf("writer lock not respected: %v", err)
	}
	storageHistory(t, store, "busy", data)
	if _, _, err := store.Compact(ctx, "busy"); !errors.Is(err, ErrHistoryBusy) {
		t.Fatalf("live session not skipped: %v", err)
	}
}

func mustStorageJSON(t *testing.T, v any) []byte {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func TestStorageScanReleasesSingleConnectionBeforeDirectoryWalk(t *testing.T) {
	store := storageFixture(t)
	store.DB.SetMaxOpenConns(1)
	storageHistory(t, store, "first", []byte("history"))
	if _, err := store.DB.Exec("INSERT INTO sessions VALUES ('second','','b','2001-01-01T00:00:00-08:00','running')"); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	walking := make(chan struct{})
	resume := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		first := true
		_, err := store.scan(ctx, StorageFilter{Limit: 10}, func(ctx context.Context, id string) (StorageSize, error) {
			if first {
				first = false
				close(walking)
				select {
				case <-resume:
				case <-ctx.Done():
					return StorageSize{}, ctx.Err()
				}
			}
			return store.Size(ctx, id)
		})
		done <- err
	}()
	defer func() {
		close(resume)
		if err := <-done; err != nil {
			t.Errorf("scan: %v", err)
		}
	}()
	select {
	case <-walking:
	case <-ctx.Done():
		t.Fatal("scan did not reach directory traversal")
	}

	var count int
	if err := store.DB.QueryRowContext(ctx, "SELECT count(*) FROM sessions").Scan(&count); err != nil || count != 2 {
		t.Fatalf("reading during directory traversal: count=%d, err=%v", count, err)
	}
}
