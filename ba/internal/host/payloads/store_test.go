package payloads

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	badb "github.com/blade-hq/blade-agent/ba/internal/db"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
	_ "modernc.org/sqlite"
)

func storeFixture(t *testing.T, pg bool) *Store {
	t.Helper()
	var database *sql.DB
	if pg {
		dsn := os.Getenv("BLADE_AGENT_TEST_PG_URL")
		if dsn == "" {
			t.Skip("BLADE_AGENT_TEST_PG_URL not set")
		}
		cfg, err := pgx.ParseConfig(dsn)
		if err != nil {
			t.Fatal(err)
		}
		admin := stdlib.OpenDB(*cfg)
		t.Cleanup(func() { admin.Close() })
		schema := fmt.Sprintf("payload_%d", time.Now().UnixNano())
		if _, err = admin.Exec("CREATE SCHEMA " + schema); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			if _, err := admin.Exec("DROP SCHEMA " + schema + " CASCADE"); err != nil {
				t.Error(err)
			}
		})
		cfg.RuntimeParams["search_path"] = schema
		database = stdlib.OpenDB(*cfg)
	} else {
		dsn, err := badb.SQLiteDSN(filepath.Join(t.TempDir(), "test.db"))
		if err != nil {
			t.Fatal(err)
		}
		database, err = sql.Open("sqlite", dsn)
		if err != nil {
			t.Fatal(err)
		}
		database.SetMaxOpenConns(1)
	}
	t.Cleanup(func() { database.Close() })
	for _, q := range []string{
		`CREATE TABLE sessions(id TEXT PRIMARY KEY,user_id TEXT,is_pinned BOOLEAN NOT NULL DEFAULT FALSE,updated_at TEXT NOT NULL)`,
		`INSERT INTO sessions VALUES('s1','alice',FALSE,'2026-01-01T00:00:00Z'),('s2','bob',FALSE,'2026-01-01T00:00:00Z')`,
		`CREATE TABLE llm_payloads(id TEXT PRIMARY KEY,session_id TEXT NOT NULL,loop_name TEXT NOT NULL,chat_run_id TEXT,seq INTEGER NOT NULL,model TEXT NOT NULL,request_body_json TEXT,message_count INTEGER,tools_count INTEGER,response_summary_json TEXT,started_at TEXT NOT NULL,finished_at TEXT,duration_ms INTEGER,error TEXT,source TEXT,prompt_tokens INTEGER,completion_tokens INTEGER,cached_tokens INTEGER,request_url TEXT,decision_trace_json TEXT,UNIQUE(session_id,loop_name))`,
		`CREATE TABLE llm_call_metrics(id TEXT PRIMARY KEY,session_id TEXT NOT NULL,loop_name TEXT NOT NULL,chat_run_id TEXT,model TEXT NOT NULL,source TEXT NOT NULL,node_id TEXT,finished_at TEXT NOT NULL,duration_ms INTEGER,stream_duration_ms INTEGER,error TEXT,prompt_tokens INTEGER,completion_tokens INTEGER,cached_tokens INTEGER)`,
		`CREATE TABLE payload_annotations(id TEXT PRIMARY KEY,payload_id TEXT NOT NULL REFERENCES llm_payloads(id) ON DELETE CASCADE,session_id TEXT NOT NULL,comment TEXT)`,
	} {
		if _, err := database.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	s := New(database, pg, t.TempDir(), "test-node")
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second*5)
		defer cancel()
		if err := s.Close(ctx); err != nil {
			t.Error(err)
		}
	})
	return s
}
func eachDB(t *testing.T, run func(*testing.T, *Store)) {
	for _, pg := range []bool{false, true} {
		name := "sqlite"
		if pg {
			name = "postgres"
		}
		t.Run(name, func(t *testing.T) { run(t, storeFixture(t, pg)) })
	}
}
func observation(id, loop string) Observation {
	duration := int64(12)
	run := "run"
	url := "http://model/chat"
	finish := "stop"
	return Observation{Record: Record{ID: id, SessionID: "s1", UserID: "alice", LoopName: loop, ChatRunID: &run, Model: "model", RequestBody: json.RawMessage(`{"messages":[{"role":"user","content":"你好"}],"tools":[]}`), StartedAt: "2026-10-27T00:00:00Z", RequestURL: &url, Source: "ui", DecisionTrace: json.RawMessage(`{"call_role":"main"}`)}, DurationMS: &duration, Response: &Summary{FinishReason: &finish, Usage: map[string]json.RawMessage{"prompt_tokens": json.RawMessage(`10`), "completion_tokens": json.RawMessage(`2`), "prompt_tokens_details": json.RawMessage(`{"cached_tokens":3}`)}, ContentLen: 2}}
}
func enqueue(t *testing.T, s *Store, o Observation) {
	t.Helper()
	if ok, err := s.Enqueue(o); err != nil || !ok {
		t.Fatalf("enqueue: %t %v", ok, err)
	}
	if err := s.Flush(context.Background(), o.SessionID); err != nil {
		t.Fatal(err)
	}
}
func rows(t *testing.T, s *Store, table string) int {
	t.Helper()
	var n int
	if err := s.DB.QueryRow("SELECT COUNT(*) FROM " + table).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func TestLatestSnapshotAndMetrics(t *testing.T) {
	eachDB(t, func(t *testing.T, s *Store) {
		enqueue(t, s, observation("first", "root"))
		if _, err := s.DB.Exec(`INSERT INTO payload_annotations(id,payload_id,session_id,comment)VALUES('note','first','s1','check')`); err != nil {
			t.Fatal(err)
		}
		enqueue(t, s, observation("second", "root"))
		enqueue(t, s, observation("child", "agent:one"))
		if rows(t, s, "llm_payloads") != 2 || rows(t, s, "llm_call_metrics") != 3 || rows(t, s, "payload_annotations") != 0 {
			t.Fatal("snapshot/metric/annotation semantics changed")
		}
		var id string
		var seq, pt, ct, cache int
		var body sql.NullString
		if err := s.DB.QueryRow(`SELECT id,seq,prompt_tokens,completion_tokens,cached_tokens,request_body_json FROM llm_payloads WHERE loop_name='root'`).Scan(&id, &seq, &pt, &ct, &cache, &body); err != nil {
			t.Fatal(err)
		}
		if id != "second" || seq != 1 || pt != 10 || ct != 2 || cache != 3 || body.Valid {
			t.Fatalf("metadata %s %d %d %d %d %+v", id, seq, pt, ct, cache, body)
		}
		if _, err := os.Stat(s.bodyPath("s1", "first")); !os.IsNotExist(err) {
			t.Fatal("old body retained")
		}
		b, err := os.ReadFile(s.bodyPath("s1", "second"))
		if err != nil || !strings.Contains(string(b), "你好") {
			t.Fatalf("body: %s %v", b, err)
		}
		var node string
		if err = s.DB.QueryRow(`SELECT node_id FROM llm_call_metrics WHERE id='second'`).Scan(&node); err != nil || node != "test-node" {
			t.Fatalf("node %q %v", node, err)
		}
	})
}

func TestUsageUnknownIsNotZero(t *testing.T) {
	for _, tc := range []struct {
		raw   string
		valid bool
	}{{`0`, true}, {`10`, true}, {`-1`, false}, {`1.5`, false}, {`true`, false}, {`"12"`, false}, {`null`, false}} {
		got := token(json.RawMessage(tc.raw))
		if (got != nil) != tc.valid {
			t.Fatalf("token(%s)=%v", tc.raw, got)
		}
	}
}

func TestStaleCleanupRechecksSessionAndKeepsMetrics(t *testing.T) {
	eachDB(t, func(t *testing.T, s *Store) {
		enqueue(t, s, observation("first", "root"))
		if _, err := s.DB.Exec(`UPDATE sessions SET is_pinned=TRUE WHERE id='s1'`); err != nil {
			t.Fatal(err)
		}
		changed, err := s.Control(context.Background(), "s1", "purge-stale", "2026-05-01")
		if err != nil || changed {
			t.Fatalf("pinned: %t %v", changed, err)
		}
		if _, err = s.DB.Exec(`UPDATE sessions SET is_pinned=FALSE,updated_at='2026-10-27' WHERE id='s1'`); err != nil {
			t.Fatal(err)
		}
		changed, err = s.Control(context.Background(), "s1", "purge-stale", "2026-05-01")
		if err != nil || changed {
			t.Fatalf("refreshed: %t %v", changed, err)
		}
		changed, err = s.Control(context.Background(), "s1", "purge-stale", "2026-12-01")
		if err != nil || !changed {
			t.Fatalf("stale: %t %v", changed, err)
		}
		if rows(t, s, "llm_payloads") != 0 || rows(t, s, "llm_call_metrics") != 1 {
			t.Fatal("cleanup lost metrics")
		}
		if _, err = os.Stat(filepath.Join(s.Workspace, ".payloads", "s1")); !os.IsNotExist(err) {
			t.Fatal("body not purged")
		}
	})
}

func TestDeletedSessionRejectsDelayedWrite(t *testing.T) {
	eachDB(t, func(t *testing.T, s *Store) {
		enqueue(t, s, observation("first", "root"))
		conn, err := s.DB.Conn(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		if _, err = conn.ExecContext(context.Background(), "BEGIN"); err != nil {
			t.Fatal(err)
		}
		if s.Postgres {
			if _, err = conn.ExecContext(context.Background(), `SELECT pg_advisory_xact_lock(hashtextextended('s1',0))`); err != nil {
				t.Fatal(err)
			}
		}
		if _, err = conn.ExecContext(context.Background(), `DELETE FROM llm_payloads WHERE session_id='s1'`); err != nil {
			t.Fatal(err)
		}
		if _, err = conn.ExecContext(context.Background(), `DELETE FROM llm_call_metrics WHERE session_id='s1'`); err != nil {
			t.Fatal(err)
		}
		if _, err = conn.ExecContext(context.Background(), `DELETE FROM sessions WHERE id='s1'`); err != nil {
			t.Fatal(err)
		}
		if ok, err := s.Enqueue(observation("late", "root")); !ok || err != nil {
			t.Fatal(ok, err)
		}
		if _, err = conn.ExecContext(context.Background(), "COMMIT"); err != nil {
			t.Fatal(err)
		}
		conn.Close()
		os.RemoveAll(filepath.Join(s.Workspace, ".payloads", "s1"))
		if err = s.Flush(context.Background(), "s1"); err != nil {
			t.Fatal(err)
		}
		if rows(t, s, "llm_payloads") != 0 || rows(t, s, "llm_call_metrics") != 0 {
			t.Fatal("late observation recreated deleted rows")
		}
		if _, err = os.Stat(s.bodyPath("s1", "late")); !os.IsNotExist(err) {
			t.Fatal("late body recreated")
		}
	})
}

func TestDeleteRollbackAndCancelledReaderDoNotDisableWriter(t *testing.T) {
	eachDB(t, func(t *testing.T, s *Store) {
		enqueue(t, s, observation("before", "root"))
		conn, err := s.DB.Conn(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		if _, err = conn.ExecContext(context.Background(), "BEGIN"); err != nil {
			t.Fatal(err)
		}
		if s.Postgres {
			if _, err = conn.ExecContext(context.Background(), `SELECT pg_advisory_xact_lock(hashtextextended('s1',0))`); err != nil {
				t.Fatal(err)
			}
		}
		for _, q := range []string{`DELETE FROM llm_payloads WHERE session_id='s1'`, `DELETE FROM llm_call_metrics WHERE session_id='s1'`, `DELETE FROM sessions WHERE id='s1'`} {
			if _, err = conn.ExecContext(context.Background(), q); err != nil {
				t.Fatal(err)
			}
		}
		if _, err = conn.ExecContext(context.Background(), `SELECT * FROM deliberately_missing_table`); err == nil {
			t.Fatal("fixture delete did not fail")
		}
		if ok, err := s.Enqueue(observation("after", "root")); !ok || err != nil {
			t.Fatal(ok, err)
		}
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		if err = s.Flush(ctx, "s1"); err == nil {
			t.Fatal("cancelled waiter unexpectedly completed")
		}
		if _, err = conn.ExecContext(context.Background(), "ROLLBACK"); err != nil {
			t.Fatal(err)
		}
		conn.Close()
		if err = s.Flush(context.Background(), "s1"); err != nil {
			t.Fatal(err)
		}
		if rows(t, s, "llm_payloads") != 1 || rows(t, s, "llm_call_metrics") != 2 {
			t.Fatal("rollback lost snapshots or blocked future writes")
		}
		var id string
		if err = s.DB.QueryRow(`SELECT id FROM llm_payloads WHERE session_id='s1'`).Scan(&id); err != nil || id != "after" {
			t.Fatalf("writer disabled after failed delete: %q %v", id, err)
		}
	})
}

func TestBoundedLargeBodiesWithSlowStorage(t *testing.T) {
	eachDB(t, func(t *testing.T, s *Store) {
		conn, err := s.DB.Conn(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		if _, err = conn.ExecContext(context.Background(), "BEGIN"); err != nil {
			t.Fatal(err)
		}
		if s.Postgres {
			if _, err = conn.ExecContext(context.Background(), `SELECT pg_advisory_xact_lock(hashtextextended('s1',0))`); err != nil {
				t.Fatal(err)
			}
		}
		body := json.RawMessage(`{"messages":[{"role":"user","content":"` + strings.Repeat("x", 256<<10) + `"}],"tools":[]}`)
		started := time.Now()
		for i := 0; i < 16; i++ {
			o := observation(fmt.Sprintf("large-%02d", i), "root")
			o.RequestBody = append(json.RawMessage(nil), body...)
			if ok, err := s.Enqueue(o); !ok || err != nil {
				t.Fatal(ok, err)
			}
		}
		accepted := time.Since(started)
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		if err = s.Flush(ctx, "s1"); err == nil {
			t.Fatal("slow storage did not hold accepted writes")
		}
		if _, err = conn.ExecContext(context.Background(), "COMMIT"); err != nil {
			t.Fatal(err)
		}
		conn.Close()
		if err = s.Flush(context.Background(), "s1"); err != nil {
			t.Fatal(err)
		}
		if rows(t, s, "llm_call_metrics") != 16 || rows(t, s, "llm_payloads") != 1 {
			t.Fatal("bounded backlog lost records")
		}
		b, err := os.ReadFile(s.bodyPath("s1", "large-15"))
		if err != nil || len(b) != len(body) {
			t.Fatalf("body truncated %d/%d %v", len(b), len(body), err)
		}
		t.Logf("store-only workload: 16 bodies x %d bytes; enqueue elapsed=%s; blocked SQL then drain=%s; no HTTP/model capacity claim", len(body), accepted, time.Since(started))
	})
}

func TestEmptyOptionalMetadataMatchesPythonStorage(t *testing.T) {
	eachDB(t, func(t *testing.T, s *Store) {
		o := observation("empty-fields", "root")
		empty := ""
		o.ChatRunID = &empty
		o.FinishedAt = &empty
		o.DecisionTrace = json.RawMessage(`{}`)
		enqueue(t, s, o)
		var run, trace sql.NullString
		var finished string
		if err := s.DB.QueryRow(`SELECT chat_run_id,decision_trace_json,finished_at FROM llm_payloads WHERE id='empty-fields'`).Scan(&run, &trace, &finished); err != nil {
			t.Fatal(err)
		}
		if !run.Valid || run.String != "" || trace.Valid || finished == "" {
			t.Fatalf("optional metadata changed: run=%+v trace=%+v finished=%q", run, trace, finished)
		}
	})
}
