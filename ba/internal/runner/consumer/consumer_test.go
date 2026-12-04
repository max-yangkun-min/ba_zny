package consumer

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/alicebob/miniredis/v2"
	"github.com/blade-hq/blade-agent/ba/internal/db"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/redis/go-redis/v9"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	_ "modernc.org/sqlite"
)

func fixture(t *testing.T) (Consumer, string) {
	t.Helper()
	workspace := t.TempDir()
	root := filepath.Join(workspace, "s1", ".blade", "history")
	if err := os.MkdirAll(root, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, "s1", "workspace"), 0700); err != nil {
		t.Fatal(err)
	}
	dsn, err := db.SQLiteDSN(filepath.Join(t.TempDir(), "events.db"))
	if err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { db.Close() })
	for _, q := range []string{`CREATE TABLE sessions(id TEXT PRIMARY KEY,user_id TEXT,status TEXT NOT NULL,updated_at TEXT NOT NULL,workspace_path TEXT)`, `INSERT INTO sessions VALUES('s1','alice','completed','','/workspace')`, `CREATE TABLE session_search_documents(session_id TEXT PRIMARY KEY,user_id TEXT NOT NULL,body TEXT NOT NULL,history_signature TEXT NOT NULL,indexed_at TEXT NOT NULL)`, `INSERT INTO session_search_documents VALUES('s1','alice','old body','old','')`} {
		if _, err = db.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	consumer := Consumer{DB: db, Workspace: workspace}
	if err := consumer.EnsureSchema(context.Background()); err != nil {
		t.Fatal(err)
	}
	return consumer, root
}
func TestConsumerLeavesWorkspaceCommitToServer(t *testing.T) {
	ctx := context.Background()
	c, _ := fixture(t)
	w, err := sessions.OpenWriter(c.Workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	appendRecord(t, w, "workspace_change", map[string]json.RawMessage{"data": json.RawMessage(`{"to":"/workspace/project"}`)})
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	if err := c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	var path, signature string
	if err := c.DB.QueryRow(`SELECT workspace_path FROM sessions WHERE id='s1'`).Scan(&path); err != nil || path != "/workspace" {
		t.Fatalf("path=%q err=%v", path, err)
	}
	if err := c.DB.QueryRow(`SELECT history_signature FROM session_search_documents WHERE session_id='s1'`).Scan(&signature); err != nil || !strings.HasPrefix(signature, "dirty:") {
		t.Fatalf("signature=%q err=%v", signature, err)
	}
	if seq, err := c.ReadProgress(ctx, "s1"); err != nil || seq != 1 {
		t.Fatalf("cursor=%d err=%v", seq, err)
	}
}
func appendRecord(t *testing.T, w *sessions.Writer, kind string, extra map[string]json.RawMessage) {
	t.Helper()
	if _, err := w.Append(context.Background(), sessions.Entry{Kind: kind, Extra: extra}); err != nil {
		t.Fatal(err)
	}
}
func TestConsumerIdempotentAndStartupReconciliation(t *testing.T) {
	ctx := context.Background()
	c, _ := fixture(t)
	if err := c.Reconcile(ctx); err != nil {
		t.Fatal(err)
	}
	w, err := sessions.OpenWriter(c.Workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	appendRecord(t, w, "run_start", map[string]json.RawMessage{"run_id": json.RawMessage(`"r1"`)})
	appendRecord(t, w, "message", nil)
	appendRecord(t, w, "run_end", map[string]json.RawMessage{"run_id": json.RawMessage(`"r1"`), "status": json.RawMessage(`"completed"`)})
	if err = w.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := c.DB.Exec(`UPDATE sessions SET updated_at=? WHERE id='s1'`, time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
		t.Fatal(err)
	}

	if err = c.Reconcile(ctx); err != nil {
		t.Fatal(err)
	}
	if seq, err := c.ReadProgress(ctx, "s1"); err != nil || seq != 3 {
		t.Fatalf("startup reconciliation cursor=%d err=%v", seq, err)
	}

	if err = c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	seq, err := c.ReadProgress(ctx, "s1")
	if err != nil || seq != 3 {
		t.Fatalf("cursor=%d err=%v", seq, err)
	}
	var status, signature string
	if err = c.DB.QueryRow(`SELECT status FROM sessions WHERE id='s1'`).Scan(&status); err != nil || status != "completed" {
		t.Fatalf("status=%q err=%v", status, err)
	}
	if err = c.DB.QueryRow(`SELECT history_signature FROM session_search_documents WHERE session_id='s1'`).Scan(&signature); err != nil || !strings.HasPrefix(signature, "dirty:") {
		t.Fatalf("signature=%q err=%v", signature, err)
	}
}

func TestConversationInvalidationFollowsHistoryChanges(t *testing.T) {
	for _, postgres := range []bool{false, true} {
		t.Run(fmt.Sprintf("postgres=%v", postgres), func(t *testing.T) {
			var c Consumer
			if postgres {
				c = pgFixture(t)
			} else {
				c, _ = fixture(t)
			}
			if _, err := c.DB.Exec("DELETE FROM session_search_documents"); err != nil {
				t.Fatal(err)
			}
			w, err := sessions.OpenWriter(c.Workspace, "s1", nil)
			if err != nil {
				t.Fatal(err)
			}
			defer w.Close()

			var previous string
			check := func(changed bool) {
				t.Helper()
				if err := c.Consume(t.Context(), "s1"); err != nil {
					t.Fatal(err)
				}
				var signature, body, owner string
				err := c.DB.QueryRow("SELECT history_signature,body,user_id FROM session_search_documents WHERE session_id='s1'").Scan(&signature, &body, &owner)
				if err != nil || !strings.HasPrefix(signature, "dirty:") || body != "" || owner != "alice" ||
					(signature != previous) != changed {
					t.Fatalf("signature=%q previous=%q body=%q owner=%q err=%v", signature, previous, body, owner, err)
				}
				previous = signature
			}
			for _, entry := range []sessions.Entry{
				{Kind: "message", ID: "message"},
				{Kind: "compaction", ID: "summary", ParentID: "message"},
				{Kind: "rewind_marker", TargetID: "message"},
				{Kind: "context", ID: "context"},
			} {
				if _, err := w.Append(t.Context(), entry); err != nil {
					t.Fatal(err)
				}
				check(true)
				check(false)
			}
			appendRecord(t, w, "turn_timing", nil)
			check(false)
			if _, err := w.TruncateTo(t.Context(), "message"); err != nil {
				t.Fatal(err)
			}
			check(true)
			if _, err := w.ImportHistory(t.Context(), []byte("{\"kind\":\"session_header\",\"log_seq\":1}\n"), nil); err != nil {
				t.Fatal(err)
			}
			check(true)
		})
	}
}

func TestManualCompactionKeepsWaitingSessionStatus(t *testing.T) {
	ctx := context.Background()
	c, _ := fixture(t)
	if _, err := c.DB.Exec(`UPDATE sessions SET status='waiting_for_input' WHERE id='s1'`); err != nil {
		t.Fatal(err)
	}
	w, err := sessions.OpenWriter(c.Workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	start, _ := sessions.RunStartEntry("compact", json.RawMessage(`{"start_reason":"manual-compaction"}`))
	end, _ := sessions.RunEndEntry("compact", sessions.RunOutcome{Status: "completed", CompactionRun: true})
	for _, entry := range []sessions.Entry{start, end} {
		if _, err := w.Append(ctx, entry); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	if err := c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	var status string
	if err := c.DB.QueryRow(`SELECT status FROM sessions WHERE id='s1'`).Scan(&status); err != nil || status != "waiting_for_input" {
		t.Fatalf("status=%q err=%v", status, err)
	}
}
func TestConsumerRollsBackBusinessStateWithCursor(t *testing.T) {
	ctx := context.Background()
	c, _ := fixture(t)
	w, err := sessions.OpenWriter(c.Workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	appendRecord(t, w, "run_start", nil)
	w.Close()
	c.ApplyTx = func(context.Context, *sql.Tx, string, sessions.Entry, func() (sessions.History, error)) error {
		return errors.New("business update failed")
	}
	if err = c.Consume(ctx, "s1"); err == nil {
		t.Fatal("expected callback failure")
	}
	seq, err := c.ReadProgress(ctx, "s1")
	if err != nil || seq != 0 {
		t.Fatalf("rolled back cursor %d: %v", seq, err)
	}
	var status string
	if err = c.DB.QueryRow(`SELECT status FROM sessions WHERE id='s1'`).Scan(&status); err != nil || status != "completed" {
		t.Fatalf("rolled back status %q: %v", status, err)
	}
	c.ApplyTx = nil
	if err = c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
}
func TestConsumerRejectsUncoveredGap(t *testing.T) {
	ctx := context.Background()
	c, root := fixture(t)
	if err := c.EnsureSchema(ctx); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "session.jsonl"), []byte("{\"kind\":\"run_start\",\"log_seq\":1}\n{\"kind\":\"run_end\",\"log_seq\":3,\"status\":\"completed\"}\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := c.Consume(ctx, "s1"); !errors.Is(err, ErrLogGap) {
		t.Fatalf("gap: %v", err)
	}
	seq, err := c.ReadProgress(ctx, "s1")
	if err != nil || seq != 0 {
		t.Fatalf("cursor after gap %d: %v", seq, err)
	}
}

func TestConsumerRejectsGapLargerThanSkippedLines(t *testing.T) {
	ctx := context.Background()
	c, root := fixture(t)
	data := []byte("{\"kind\":\"run_start\",\"log_seq\":1}\n{bad legacy line}\n{\"kind\":\"run_end\",\"log_seq\":4,\"status\":\"completed\"}\n")
	if err := os.WriteFile(filepath.Join(root, "session.jsonl"), data, 0600); err != nil {
		t.Fatal(err)
	}
	if err := c.Consume(ctx, "s1"); !errors.Is(err, ErrLogGap) {
		t.Fatalf("uncovered gap: %v", err)
	}
	seq, err := c.ReadProgress(ctx, "s1")
	if err != nil || seq != 0 {
		t.Fatalf("cursor after gap: %d %v", seq, err)
	}
}

func TestConsumerRebuildsRetainedStateAcrossTruncate(t *testing.T) {
	ctx := context.Background()
	c, _ := fixture(t)
	if _, err := c.DB.Exec(`UPDATE sessions SET status='created' WHERE id='s1'`); err != nil {
		t.Fatal(err)
	}
	w, err := sessions.OpenWriter(c.Workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	appendRecord(t, w, "session_header", nil)
	appendRecord(t, w, "run_start", map[string]json.RawMessage{"run_id": json.RawMessage(`"r1"`)})
	if _, err = w.Append(ctx, sessions.Entry{Kind: "message", ID: "a"}); err != nil {
		t.Fatal(err)
	}
	if _, err = w.Append(ctx, sessions.Entry{Kind: "message", ID: "b", ParentID: "a"}); err != nil {
		t.Fatal(err)
	}
	appendRecord(t, w, "run_end", map[string]json.RawMessage{"run_id": json.RawMessage(`"r1"`), "status": json.RawMessage(`"completed"`)})
	if _, err = w.TruncateTo(ctx, "a"); err != nil {
		t.Fatal(err)
	}
	w.Close()
	if err = c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	var status string
	if err = c.DB.QueryRow(`SELECT status FROM sessions WHERE id='s1'`).Scan(&status); err != nil || status != "completed" {
		t.Fatalf("status after truncated first read: %q %v", status, err)
	}
	seq, err := c.ReadProgress(ctx, "s1")
	if err != nil || seq != 6 {
		t.Fatalf("cursor after truncate: %d %v", seq, err)
	}
}

func TestConsumerReceivesLiveNotification(t *testing.T) {
	c, _ := fixture(t)
	server, err := miniredis.Run()
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	client := redis.NewClient(&redis.Options{Addr: server.Addr()})
	defer client.Close()
	r := runner.Redis{Client: client}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- c.Run(ctx, r) }()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		counts, err := client.PubSubNumSub(context.Background(), "runner:events").Result()
		if err == nil && counts["runner:events"] > 0 {
			break
		}
		time.Sleep(time.Millisecond)
	}
	w, err := sessions.OpenWriter(c.Workspace, "s1", r.Publisher("s1"))
	if err != nil {
		t.Fatal(err)
	}
	appendRecord(t, w, "run_start", map[string]json.RawMessage{"run_id": json.RawMessage(`"r1"`)})
	w.Close()
	for time.Now().Before(deadline) {
		seq, err := c.ReadProgress(context.Background(), "s1")
		if err == nil && seq == 1 {
			cancel()
			<-done
			return
		}
		time.Sleep(time.Millisecond)
	}
	cancel()
	<-done
	t.Fatal("live notification did not advance progress")
}

func TestConsumerSkipsMalformedLegacyLineNumber(t *testing.T) {
	ctx := context.Background()
	c, root := fixture(t)
	data := []byte("{\"kind\":\"session_header\"}\n{bad legacy line}\n{\"kind\":\"message\",\"id\":\"m1\"}\n")
	if err := os.WriteFile(filepath.Join(root, "session.jsonl"), data, 0600); err != nil {
		t.Fatal(err)
	}
	if err := c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	seq, err := c.ReadProgress(ctx, "s1")
	if err != nil || seq != 3 {
		t.Fatalf("legacy physical line cursor: %d %v", seq, err)
	}
}

func TestConsumerSkipsLegacyLinesBeforeStoredSequence(t *testing.T) {
	ctx := context.Background()
	c, root := fixture(t)
	path := filepath.Join(root, "session.jsonl")
	data := []byte("{\"kind\":\"session_header\"}\n\n{bad legacy line}\n")
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	w, err := sessions.OpenWriter(c.Workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	end, err := w.Append(ctx, sessions.Entry{Kind: "run_end", Extra: map[string]json.RawMessage{"status": json.RawMessage(`"completed"`)}})
	if err != nil || end.LogSeq != 4 {
		t.Fatalf("append: %+v %v", end, err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := c.DB.Exec(`UPDATE sessions SET status='running' WHERE id='s1'`); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := c.Consume(ctx, "s1"); err != nil {
			t.Fatal(err)
		}
	}
	seq, err := c.ReadProgress(ctx, "s1")
	if err != nil || seq != 4 {
		t.Fatalf("cursor=%d err=%v", seq, err)
	}
	var status string
	if err := c.DB.QueryRow(`SELECT status FROM sessions WHERE id='s1'`).Scan(&status); err != nil || status != "completed" {
		t.Fatalf("status=%q err=%v", status, err)
	}
}

func TestConsumerIncrementalSkipAndTruncateReplacement(t *testing.T) {
	ctx := context.Background()
	c, root := fixture(t)
	path := filepath.Join(root, "session.jsonl")
	if err := os.WriteFile(path, []byte("{\"kind\":\"session_header\"}\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = f.WriteString("{bad line}\n"); err != nil {
		t.Fatal(err)
	}
	f.Close()
	if err := c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	w, err := sessions.OpenWriter(c.Workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = w.Append(ctx, sessions.Entry{Kind: "message", ID: "a"}); err != nil {
		t.Fatal(err)
	}
	if err = c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	if seq, err := c.ReadProgress(ctx, "s1"); err != nil || seq != 3 {
		t.Fatalf("after skipped row: %d %v", seq, err)
	}
	var oldOffset int64
	if err := c.DB.QueryRow(`SELECT byte_offset FROM session_event_progress WHERE session_id='s1'`).Scan(&oldOffset); err != nil {
		t.Fatal(err)
	}
	var rebuilds int
	c.RebuildTx = func(_ context.Context, _ *sql.Tx, _ string, history sessions.History) error {
		rebuilds++
		if len(history.Entries) != 2 || history.Entries[1].Kind != "truncate" {
			t.Fatalf("rebuilt history: %+v", history.Entries)
		}
		return nil
	}
	if _, err = w.TruncateTo(ctx, ""); err != nil {
		t.Fatal(err)
	}
	w.Close()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Size() < oldOffset {
		t.Fatalf("replacement must extend past old offset: size=%d offset=%d", info.Size(), oldOffset)
	}
	if err = c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	if rebuilds != 1 {
		t.Fatalf("rebuilds=%d", rebuilds)
	}
	if seq, err := c.ReadProgress(ctx, "s1"); err != nil || seq != 4 {
		t.Fatalf("after truncate: %d %v", seq, err)
	}
}

func TestConsumerDoesNotMaterializeExternalResults(t *testing.T) {
	ctx := context.Background()
	c, root := fixture(t)
	results := filepath.Join(root, "tool-results")
	if err := os.MkdirAll(results, 0700); err != nil {
		t.Fatal(err)
	}
	toolFile := filepath.Join(results, "old-result")
	if err := os.WriteFile(toolFile, []byte{0xff}, 0600); err != nil {
		t.Fatal(err)
	}
	w, err := sessions.OpenWriter(c.Workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = w.Append(ctx, sessions.Entry{Kind: "message", Message: json.RawMessage(`{"content":"__FILE__:old-result"}`)}); err != nil {
		t.Fatal(err)
	}
	if err = c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(toolFile, []byte{0xff}, 0600); err != nil {
		t.Fatal(err)
	}
	appendRecord(t, w, "run_end", map[string]json.RawMessage{"status": json.RawMessage(`"completed"`)})
	w.Close()
	if err = c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	if seq, err := c.ReadProgress(ctx, "s1"); err != nil || seq != 2 {
		t.Fatalf("cursor=%d err=%v", seq, err)
	}
}

func TestConsumerIncrementalLegacyPhysicalLine(t *testing.T) {
	ctx := context.Background()
	c, root := fixture(t)
	path := filepath.Join(root, "session.jsonl")
	if err := os.WriteFile(path, []byte("{\"kind\":\"session_header\"}\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = f.WriteString("{bad line}\n{\"kind\":\"message\",\"id\":\"legacy\"}\n"); err != nil {
		t.Fatal(err)
	}
	f.Close()
	if err := c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	if seq, err := c.ReadProgress(ctx, "s1"); err != nil || seq != 3 {
		t.Fatalf("legacy cursor=%d err=%v", seq, err)
	}
}

func TestMetadataSnapshotIsSharedWithinBatchAndRefreshedForNextBatch(t *testing.T) {
	ctx := context.Background()
	c, _ := fixture(t)
	appendMessage := func(text string) {
		t.Helper()
		w, err := sessions.OpenWriter(c.Workspace, "s1", nil)
		if err != nil {
			t.Fatal(err)
		}
		message, _ := json.Marshal(map[string]string{"role": "assistant", "content": text})
		if _, err = w.Append(ctx, sessions.Entry{Kind: "message", Message: message}); err != nil {
			t.Fatal(err)
		}
		if err = w.Close(); err != nil {
			t.Fatal(err)
		}
	}
	appendMessage("one")
	appendMessage("two")
	var lengths []int
	c.ApplyTx = func(_ context.Context, _ *sql.Tx, _ string, _ sessions.Entry, readMetadata func() (sessions.History, error)) error {
		history, err := readMetadata()
		if err != nil {
			return err
		}
		lengths = append(lengths, len(history.Entries))
		if len(lengths) == 1 {
			appendMessage("three")
		}
		again, err := readMetadata()
		if err == nil && len(again.Entries) != len(history.Entries) {
			t.Fatalf("metadata was reopened within one batch: %d -> %d", len(history.Entries), len(again.Entries))
		}
		return err
	}
	for range 2 {
		if err := c.Consume(ctx, "s1"); err != nil {
			t.Fatal(err)
		}
	}
	if len(lengths) != 3 || lengths[0] != 2 || lengths[1] != 2 || lengths[2] != 3 {
		t.Fatalf("metadata snapshots = %v, want [2 2 3]", lengths)
	}
}

func TestConsumerInvalidatesSearchOncePerCatchup(t *testing.T) {
	ctx := context.Background()
	c, _ := fixture(t)
	for _, query := range []string{
		`CREATE TABLE search_writes(n INTEGER NOT NULL)`,
		`INSERT INTO search_writes VALUES(0)`,
		`CREATE TRIGGER count_search_writes AFTER UPDATE ON session_search_documents BEGIN UPDATE search_writes SET n=n+1; END`,
	} {
		if _, err := c.DB.Exec(query); err != nil {
			t.Fatal(err)
		}
	}
	w, err := sessions.OpenWriter(c.Workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	for range 100 {
		appendRecord(t, w, "message", nil)
	}
	if err := c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	checkWrites := func(want int) {
		t.Helper()
		var writes int
		if err := c.DB.QueryRow(`SELECT n FROM search_writes`).Scan(&writes); err != nil || writes != want {
			t.Fatalf("search invalidations=%d want=%d err=%v", writes, want, err)
		}
	}
	checkWrites(1)
	appendRecord(t, w, "message", nil)
	if err := c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	checkWrites(2)
	if seq, err := c.ReadProgress(ctx, "s1"); err != nil || seq != 101 {
		t.Fatalf("cursor=%d err=%v", seq, err)
	}
}

func TestConsumerDoesNotReplayImportedRunTerminals(t *testing.T) {
	ctx := context.Background()
	c, _ := fixture(t)
	if _, err := c.DB.Exec(`UPDATE sessions SET status='created' WHERE id='s1'`); err != nil {
		t.Fatal(err)
	}
	w, err := sessions.OpenWriter(c.Workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	archive := []byte("{\"kind\":\"session_header\",\"id\":\"source\"}\n" +
		"{\"kind\":\"run_start\",\"run_id\":\"old\"}\n" +
		"{\"kind\":\"run_end\",\"run_id\":\"old\",\"status\":\"waiting_for_input\"}\n")
	receipt, err := w.ImportHistory(ctx, archive, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	var status string
	if err := c.DB.QueryRow(`SELECT status FROM sessions WHERE id='s1'`).Scan(&status); err != nil || status != "created" {
		t.Fatalf("status after import: %q %v", status, err)
	}
	terminal, err := ReadRunTerminal(ctx, c.DB, false, "s1", "old")
	if err != nil || terminal != nil {
		t.Fatalf("imported terminal treated as live: %+v %v", terminal, err)
	}
	if seq, err := c.ReadProgress(ctx, "s1"); err != nil || seq != receipt.LogSeq {
		t.Fatalf("cursor after import: %d %v", seq, err)
	}
}
