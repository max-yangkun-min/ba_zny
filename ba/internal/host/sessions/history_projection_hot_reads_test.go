package sessions

import (
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"testing"
	"time"

	_ "github.com/jackc/pgx/v5/stdlib"
)

func TestHistoryProjectionHotReads(t *testing.T) {
	for _, driver := range []string{"sqlite", "pgx"} {
		t.Run(driver, func(t *testing.T) {
			workspace := t.TempDir()
			database := hotReadTestDB(t, driver, workspace)
			initProjectionTestDB(t, database)
			p := NewHistoryProjection(database)
			history := filepath.Join(workspace, "s", ".blade", "history")
			path := filepath.Join(history, "session.jsonl")
			for _, dir := range []string{history, filepath.Join(workspace, "s", "workspace"), filepath.Join(workspace, "legacy")} {
				if err := os.MkdirAll(dir, 0700); err != nil {
					t.Fatal(err)
				}
			}
			write := func(flags int, data string) {
				t.Helper()
				f, err := os.OpenFile(path, os.O_WRONLY|flags, 0600)
				if err != nil {
					t.Fatal(err)
				}
				_, writeErr := f.WriteString(data)
				if err := errors.Join(writeErr, f.Close()); err != nil {
					t.Fatal(err)
				}
			}
			assertRun := func(id, run, status string, wantErr error) {
				t.Helper()
				old, oldErr := ReadRunResultAt(workspace, id, run)
				got, err := p.ReadRunResult(t.Context(), workspace, id, run)
				if !errors.Is(err, wantErr) || fmt.Sprint(err) != fmt.Sprint(oldErr) || !reflect.DeepEqual(old, got) {
					t.Fatalf("run %q/%q: indexed %+v (%v), original %+v (%v), want error %v", id, run, got, err, old, oldErr, wantErr)
				}
				if status != "" && (got == nil || string(got.Extra["status"]) != fmt.Sprintf("%q", status)) {
					t.Fatalf("run %q: %+v, want status %q", run, got, status)
				}
				if status == "" && got != nil {
					t.Fatalf("run %q: got %+v, want no outcome", run, got)
				}
			}
			assertBridges := func(id string, wantFallBack bool, wantErr error, wantIDs ...string) {
				t.Helper()
				got, fallback, err := p.ReadRootToolBridgeEntries(t.Context(), workspace, id)
				var ids []string
				for _, entry := range got {
					ids = append(ids, entry.ID)
				}
				if fallback != wantFallBack || !errors.Is(err, wantErr) || !slices.Equal(ids, wantIDs) {
					t.Fatalf("bridges for %q: %v, fallback %t, err %v; want %v, %t, %v", id, ids, fallback, err, wantIDs, wantFallBack, wantErr)
				}
			}
			exec := func(query string) {
				t.Helper()
				if _, err := database.Exec(query); err != nil {
					t.Fatal(err)
				}
			}
			countRefs := func(kind string) int {
				t.Helper()
				var count int
				if err := database.QueryRow("SELECT count(*) FROM session_history_query_refs WHERE session_id='s' AND ref_kind=$1", kind).Scan(&count); err != nil {
					t.Fatal(err)
				}
				return count
			}
			assertRun("missing", "r", "", os.ErrNotExist)
			assertRun("legacy", "r", "", ErrLegacySessionLayout)
			assertRun("legacy", "", "", ErrLegacySessionLayout)
			assertRun("../s", "", "", ErrPathOutsideRoot)
			assertRun("s", "r", "", nil)
			assertRun("s", "", "", nil)
			assertBridges("s", false, nil)
			assertBridges("missing", false, os.ErrNotExist)
			assertBridges("legacy", false, ErrLegacySessionLayout)

			const header = `{"kind":"session_header","id":"s"}` + "\n"
			const start = `{"kind":"message","id":"m","message":{"role":"user"}}` + "\n"
			const first = `{"kind":"run_end","run_id":"r","status":"waiting_for_input"}` + "\n"
			const second = `{"kind":"run_end","run_id":"r","status":"completed"}` + "\n"
			const b1 = `{"kind":"tool_bridge","id":"b1","parent_id":"m"}` + "\n"
			const b2 = `{"kind":"tool_bridge","id":"b2","parent_id":"b1"}` + "\n"
			write(os.O_CREATE|os.O_TRUNC, header+start+first+second)
			assertRun("s", "r", "completed", nil)
			assertRun("s", "unknown", "", nil)
			assertBridges("s", false, nil)
			if got := countRefs("run_end"); got != 2 {
				t.Fatalf("run refs = %d, want 2", got)
			}

			// Dropping parse_version simulates a row already built by v1.
			exec("UPDATE session_history_projection SET parse_version=1 WHERE session_id='s'")
			exec("DELETE FROM session_history_query_refs WHERE ref_kind='run_end'")
			assertRun("s", "r", "completed", nil)
			if state, err := loadProjectionState(t.Context(), database, "s"); err != nil || state.parseVersion != historyProjectionParseVersion {
				t.Fatalf("upgraded parse version = %d, %v", state.parseVersion, err)
			}

			// A full rebuild would delete the sentinel. An append must keep it
			// along with the previous refs and insert distinct PKs for new lines.
			exec("UPDATE session_history_query_refs SET ref_kind='test_delta_sentinel' WHERE ref_kind='input'")
			const final = `{"kind":"run_start","kind":"run_end","run_id":"old","run_id":"r","RUN_ID":"alias","status":"failed"}` + "\n"
			write(os.O_APPEND, b1+b2+final)
			assertRun("s", "r", "failed", nil)
			assertRun("s", "alias", "", nil)
			assertRun("s", "old", "", nil)
			assertBridges("s", false, nil, "b1", "b2")
			if sentinels, runs := countRefs("test_delta_sentinel"), countRefs("run_end"); sentinels != 1 || runs != 3 {
				t.Fatalf("delta lost existing rows or failed to append: sentinel=%d run_end=%d", sentinels, runs)
			}

			write(os.O_APPEND, `{"kind":"rewind_marker","target_id":"b1"}`+"\n")
			assertBridges("s", false, nil, "b1")
			assertRun("s", "r", "failed", nil)
			if countRefs("test_delta_sentinel") != 0 {
				t.Fatal("rewind did not rebuild")
			}

			// Only the exact-case loop_name controls visibility in Entry.
			write(os.O_APPEND, `{"kind":"message","id":"alias","parent_id":"b1","LOOP_NAME":"child"}`+"\n")
			assertBridges("s", false, nil, "b1")
			write(os.O_APPEND, `{"kind":"message","id":"child","parent_id":"alias","loop_name":"child"}`+"\n")
			assertBridges("s", true, nil)
			write(os.O_APPEND, `{"kind":"rewind_marker","target_id":"b1"}`+"\n")
			assertBridges("s", false, nil, "b1")
			subagents := filepath.Join(history, subagentsDir)
			if err := os.Mkdir(subagents, 0700); err != nil {
				t.Fatal(err)
			}
			child := filepath.Join(subagents, "agent-child.jsonl")
			if err := os.WriteFile(child, []byte{0xff}, 0600); err != nil {
				t.Fatal(err)
			}
			assertBridges("s", true, nil)
			if _, err := ReadHistoryAt(workspace, "s"); err == nil {
				t.Fatal("original loader did not detect corrupt child")
			}
			if err := os.Remove(child); err != nil {
				t.Fatal(err)
			}

			// A complete record without a newline is visible to the original
			// reader but outside the indexed newline-committed prefix.
			write(os.O_APPEND, `{"kind":"run_end","run_id":"r","status":"partial_tail"}`)
			assertRun("s", "r", "partial_tail", nil)
			assertBridges("s", true, nil)
			write(os.O_APPEND, "\n")
			assertRun("s", "r", "partial_tail", nil)
			assertBridges("s", false, nil, "b1")

			write(os.O_APPEND, "[]\n")
			assertRun("s", "r", "partial_tail", nil)
			assertBridges("s", true, nil)

			// Imports need not write parents before children. Responses must
			// still follow the branch from root to tip.
			write(os.O_TRUNC, header+start+b2+b1+`{"kind":"rewind_marker","target_id":"b2"}`+"\n")
			assertBridges("s", false, nil, "b1", "b2")

			write(os.O_TRUNC, header+start)
			assertRun("s", "r", "", nil)
			assertBridges("s", false, nil)
			if err := os.Remove(path); err != nil {
				t.Fatal(err)
			}
			assertRun("s", "r", "", nil)
			assertBridges("s", false, nil)
		})
	}
}

func hotReadTestDB(t *testing.T, driver, workspace string) *sql.DB {
	t.Helper()
	if driver == "sqlite" {
		return openProjectionTestDB(t, filepath.Join(workspace, "projection.db"))
	}
	dsn := os.Getenv("BLADE_TEST_POSTGRES_URL")
	if dsn == "" {
		t.Skip("set BLADE_TEST_POSTGRES_URL for PostgreSQL")
	}
	admin, err := sql.Open(driver, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { admin.Close() })
	schema := fmt.Sprintf("history_hot_reads_%d", time.Now().UnixNano())
	if _, err := admin.Exec("CREATE SCHEMA " + schema); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := admin.Exec("DROP SCHEMA " + schema + " CASCADE"); err != nil {
			t.Error(err)
		}
	})
	parsed, err := url.Parse(dsn)
	if err != nil {
		t.Fatal(err)
	}
	query := parsed.Query()
	query.Set("search_path", schema)
	parsed.RawQuery = query.Encode()
	database, err := sql.Open(driver, parsed.String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { database.Close() })
	return database
}
