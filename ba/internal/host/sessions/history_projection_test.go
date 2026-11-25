package sessions

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/db"
)

func TestHistoryProjectionReadsWhileJournalKeepsGrowing(t *testing.T) {
	workspace := t.TempDir()
	database := openProjectionTestDB(t, filepath.Join(workspace, "projection.db"))
	initProjectionTestDB(t, database)
	p := NewHistoryProjection(database)
	history := filepath.Join(workspace, "s", ".blade", "history")
	for _, dir := range []string{history, filepath.Join(workspace, "s", "workspace")} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	path := filepath.Join(history, "session.jsonl")
	const journal = `{"kind":"session_header","id":"s"}` + "\n" +
		`{"kind":"message","id":"u","input_run_id":"r","message":{"role":"user","content":"hello"}}` + "\n" +
		`{"kind":"run_end","run_id":"r","status":"completed"}` + "\n"
	if err := os.WriteFile(path, []byte(journal), 0600); err != nil {
		t.Fatal(err)
	}

	// Append during each projected read. A bounded direct read still sees the
	// same input even when the file grows before it finishes.
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	appendLine, appended := make(chan struct{}), make(chan error)
	defer close(appendLine)
	go func() {
		for range appendLine {
			_, err := f.WriteString(`{"kind":"run_start","run_id":"later"}` + "\n")
			appended <- err
		}
	}()
	var reads int
	got, err := p.ReadMessages(t.Context(), workspace, "s", MessageHistoryQuery{Inputs: true}, true, func(e Entry, _ bool) ([]byte, error) {
		reads++
		appendLine <- struct{}{}
		return []byte(e.ID), <-appended
	})
	if err != nil || !reflect.DeepEqual(got, [][]byte{[]byte("u")}) || reads != 4 {
		t.Fatalf("messages after %d reads: %q, %v", reads, got, err)
	}

	// A projected run reference can also be invalidated midway through a
	// lookup. Leave it invalid across all retries and verify the durable answer.
	if _, err := p.ReadRunResult(t.Context(), workspace, "s", "r"); err != nil {
		t.Fatal(err)
	}
	if _, err := database.Exec("UPDATE session_history_query_refs SET byte_offset=0 WHERE ref_kind='run_end'"); err != nil {
		t.Fatal(err)
	}
	entry, err := p.ReadRunResult(t.Context(), workspace, "s", "r")
	if err != nil || entry == nil || string(entry.Extra["status"]) != `"completed"` {
		t.Fatalf("run result: %+v, %v", entry, err)
	}

	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := p.ReadRunResult(ctx, workspace, "s", "r"); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled run read: %v", err)
	}
}

func openProjectionTestDB(t *testing.T, file string) *sql.DB {
	t.Helper()
	dsn, err := db.SQLiteDSN(file)
	if err != nil {
		t.Fatal(err)
	}
	database, err := sql.Open("sqlite", dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { database.Close() })
	return database
}

func initProjectionTestDB(t *testing.T, database *sql.DB) {
	t.Helper()
	migration, err := os.ReadFile("../../../../server/alembic/versions/e74c92b1a603_session_history_projection.py")
	if err != nil {
		t.Fatal(err)
	}
	ddl := regexp.MustCompile(`(?s)CREATE TABLE [^"]+`).FindAll(migration, -1)
	if len(ddl) != 3 {
		t.Fatalf("migration table count = %d", len(ddl))
	}
	if _, err := database.Exec("CREATE TABLE sessions (id TEXT PRIMARY KEY)"); err != nil {
		t.Fatal(err)
	}
	if _, err := database.Exec("INSERT INTO sessions VALUES ('s')"); err != nil {
		t.Fatal(err)
	}
	for _, query := range ddl {
		if _, err := database.Exec(string(query)); err != nil {
			t.Fatal(err)
		}
	}
}

func TestHistoryProjectionJournalChanges(t *testing.T) {
	workspace := t.TempDir()
	path := filepath.Join(workspace, "s", ".blade", "history", "session.jsonl")
	for _, dir := range []string{filepath.Dir(path), filepath.Join(workspace, "s", "workspace")} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	file := filepath.Join(workspace, "projection.db")
	database := openProjectionTestDB(t, file)
	initProjectionTestDB(t, database)
	p := NewHistoryProjection(database)
	ctx := t.Context()
	write := func(data string, appendOnly bool) {
		t.Helper()
		flags := os.O_CREATE | os.O_WRONLY | os.O_TRUNC
		if appendOnly {
			flags = os.O_APPEND | os.O_WRONLY
		}
		f, err := os.OpenFile(path, flags, 0600)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.WriteString(data); err != nil {
			t.Fatal(err)
		}
		if err := f.Close(); err != nil {
			t.Fatal(err)
		}
	}
	assertParity := func(request string) {
		t.Helper()
		want, legacyErr := ReadRequestEvidenceContextAt(ctx, workspace, "s", request)
		got, err := p.RequestEvidence(ctx, workspace, "s", request)
		if fmt.Sprint(err) != fmt.Sprint(legacyErr) || got != want {
			t.Fatalf("request %s: %v, %v != %v, %v", request, got, err, want, legacyErr)
		}
		wantTip, wantPlan, legacyErr := ReadSessionActivePlanAt(ctx, workspace, "s")
		tip, plan, err := p.ActivePlan(ctx, workspace, "s")
		if fmt.Sprint(err) != fmt.Sprint(legacyErr) || tip != wantTip || !reflect.DeepEqual(plan, wantPlan) {
			t.Fatalf("plan: %s, %+v, %v != %s, %+v, %v", tip, plan, err, wantTip, wantPlan, legacyErr)
		}
		encode := func(e Entry, recovery bool) ([]byte, error) {
			return fmt.Appendf(nil, "%s/%s/%d/%t", e.ID, e.Kind, e.LogSeq, recovery), nil
		}
		for _, q := range []MessageHistoryQuery{{Inputs: true}, {RunID: "r"}, {ToolCallID: "a"}, {ToolCallID: "b", RunID: "r"}} {
			want, legacyErr := ReadMessageHistory(ctx, workspace, "s", q, true, encode)
			got, err := p.ReadMessages(ctx, workspace, "s", q, true, encode)
			if fmt.Sprint(err) != fmt.Sprint(legacyErr) || !reflect.DeepEqual(got, want) {
				t.Fatalf("query %+v: %q, %v != %q, %v", q, got, err, want, legacyErr)
			}
		}
	}
	const header = `{"kind":"session_header","id":"s"}` + "\n"
	const user = `{"kind":"message","id":"u","client_request_id":"first","input_run_id":"r","message":{"role":"user"}}` + "\n"
	const assistant = `{"kind":"message","id":"t","parent_id":"u","input_run_id":"r","message":{"role":"assistant","tool_calls":[{"id":"a"},{"id":"b"},{"id":"a"}]}}` + "\n"
	const answer = `{"kind":"ask_user_answer","id":"q","parent_id":"t","run_id":"r"}` + "\n"
	const plan = `{"kind":"plan_update","id":"p","parent_id":"q","log_seq":18446744073709551615}` + "\n"
	write(header+user+assistant, false)
	assertParity("first")
	first, err := loadProjectionState(ctx, database, "s")
	if err != nil || first.offset == 0 {
		t.Fatalf("initial state %+v: %v", first, err)
	}
	const recovery = `{"kind":"run_start","run_id":"r","model_recovery_from":"previous"}` + "\n"
	write(answer+plan+recovery, true)
	assertParity("first")
	next, err := loadProjectionState(ctx, database, "s")
	if err != nil || next.stateRevision != first.stateRevision+1 || next.offset <= first.offset || next.lastSeq != "18446744073709551615" {
		t.Fatalf("append state %+v: %v", next, err)
	}
	p = NewHistoryProjection(openProjectionTestDB(t, file))
	assertParity("first")
	reopened, err := loadProjectionState(ctx, p.db, "s")
	if err != nil || reopened.stateRevision != next.stateRevision {
		t.Fatalf("reopen rewrote projection: %+v, %v", reopened, err)
	}
	write(strings.Replace(header+user+assistant+answer+plan+recovery, "first", "other", 1), false)
	assertParity("first")
	assertParity("other")
	write(`{"kind":"rewind_marker","target_id":"u"}`+"\n", true)
	assertParity("other")
	write(`{"kind":"truncate","epoch":18446744073709551615,"import_boundary":true,"log_seq":42}`+"\n", true)
	assertParity("other")
	write(`{"kind":"message","id":"x","parent_id":"u","client_request_id":"other","input_run_id":"r","message":{"role":"user"}}`, true)
	assertParity("other")
	write("\n"+`{"kind":"message","id":"y","parent_id":"x","client_request_id":"other","input_run_id":"different","message":{"role":"user"}}`+"\n", true)
	assertParity("other")
	const invalid = `{"kind":"plan_update","id":"bad","log_seq":"x"}` + "\n"
	write(invalid+`{"kind":"truncate","import_boundary":true}`+"\n", true)
	assertParity("other")
	invalidState, err := loadProjectionState(ctx, p.db, "s")
	if err != nil || invalidState.strictError == "" || invalidState.offset == invalidState.version.size {
		t.Fatalf("strict prefix not recorded: %+v, %v", invalidState, err)
	}
	write(header+user, false)
	start := make(chan struct{})
	results := make(chan error, 2)
	for _, pool := range []*sql.DB{database, p.db} {
		go func(pool *sql.DB) {
			<-start
			result, err := NewHistoryProjection(pool).RequestEvidence(ctx, workspace, "s", "first")
			if err == nil && result.Status != "consumed" {
				err = fmt.Errorf("unexpected evidence: %+v", result)
			}
			results <- err
		}(pool)
	}
	close(start)
	for range 2 {
		if err := <-results; err != nil {
			t.Fatal(err)
		}
	}
	// A blank committed line cannot substitute for the header after a tail repair.
	write("\n"+strings.TrimSuffix(user, "\n"), false)
	assertParity("first")
	write("\n", true)
	assertParity("first")
	// A rejected CAS cannot overwrite the committed projection.
	update := &historyProjectionUpdate{state: next}
	if err := commitHistoryProjection(context.Background(), database, "s", first, update); err != ErrPathChanged {
		t.Fatalf("stale update: %v", err)
	}
	if _, err := database.Exec("DELETE FROM sessions WHERE id='s'"); err != nil {
		t.Fatal(err)
	}
	for _, table := range []string{"session_history_projection", "session_request_evidence", "session_history_query_refs"} {
		var count int
		if err := database.QueryRow("SELECT count(*) FROM " + table).Scan(&count); err != nil || count != 0 {
			t.Fatalf("session deletion left %d rows in %s: %v", count, table, err)
		}
	}
}
