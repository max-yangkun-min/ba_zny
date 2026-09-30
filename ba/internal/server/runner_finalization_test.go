package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/consumer"
	"github.com/redis/go-redis/v9"
	_ "modernc.org/sqlite"
)

func finalizationFixture(t *testing.T) (consumer.Consumer, runner.HistoryWrites) {
	return finalizationFixtureDB(t, false)
}

func finalizationFixtureDB(t *testing.T, pg bool) (consumer.Consumer, runner.HistoryWrites) {
	t.Helper()
	workspace := t.TempDir()
	for _, path := range []string{"s1/.blade/history", "s1/workspace"} {
		if err := os.MkdirAll(filepath.Join(workspace, path), 0700); err != nil {
			t.Fatal(err)
		}
	}
	var db *sql.DB
	if pg {
		url := os.Getenv("BLADE_AGENT_TEST_PG_URL")
		if url == "" {
			t.Skip("BLADE_AGENT_TEST_PG_URL is not set")
		}
		config, err := pgx.ParseConfig(url)
		if err != nil {
			t.Fatal(err)
		}
		admin := stdlib.OpenDB(*config)
		t.Cleanup(func() { admin.Close() })
		schema := fmt.Sprintf("p9r4_business_%d", time.Now().UnixNano())
		if _, err = admin.Exec(`CREATE SCHEMA ` + schema); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			if _, err := admin.Exec(`DROP SCHEMA ` + schema + ` CASCADE`); err != nil {
				t.Error(err)
			}
		})
		config.RuntimeParams["search_path"] = schema
		db = stdlib.OpenDB(*config)
	} else {
		var err error
		db, err = sql.Open("sqlite", filepath.Join(t.TempDir(), "finalize.db"))
		if err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() { db.Close() })
	for _, q := range []string{
		`CREATE TABLE sessions(id TEXT PRIMARY KEY,status TEXT,updated_at TEXT,intent TEXT,feedback_eligible_entry_id TEXT)`,
		`INSERT INTO sessions VALUES('s1','created','','',NULL)`,
		`CREATE TABLE session_search_documents(session_id TEXT PRIMARY KEY,history_signature TEXT)`,
		`CREATE TABLE session_runtime(session_id TEXT,runtime_type TEXT)`,
		`INSERT INTO session_runtime VALUES('s1','daemon')`,
		`CREATE TABLE memories(id INTEGER PRIMARY KEY,type TEXT,content TEXT,source_session TEXT,user_id TEXT,skill_name TEXT,created_at TEXT,updated_at TEXT,record_type TEXT,scope TEXT,owner TEXT,topic TEXT,write_reason TEXT,disabled BOOLEAN DEFAULT FALSE,superseded_by INTEGER)`,
	} {
		if pg {
			q = strings.Replace(q, "id INTEGER PRIMARY KEY", "id BIGSERIAL PRIMARY KEY", 1)
		}
		if _, err := db.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	c := NewRunnerConsumer(db, workspace, pg)
	if err := c.EnsureSchema(context.Background()); err != nil {
		t.Fatal(err)
	}
	r := miniredis.RunT(t)
	client := redis.NewClient(&redis.Options{Addr: r.Addr()})
	t.Cleanup(func() { client.Close() })
	return c, runner.HistoryWrites{Workspace: workspace, Queue: runner.Redis{Client: client}}
}

func appendFinalizationRun(t *testing.T, c consumer.Consumer, rid string, ended bool) {
	t.Helper()
	ctx := context.Background()
	w, err := sessions.OpenWriter(c.Workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	entries, err := w.Entries()
	if err != nil {
		t.Fatal(err)
	}
	start, _ := sessions.RunStartEntry(rid, json.RawMessage(`{"mode":"executing","runtime_type":"daemon"}`))
	start.Extra["run_spec"] = json.RawMessage(`{"mode":"executing","runtime_type":"daemon","branch_tip":"` + sessions.HistoryFromEntries(entries).ActiveBranch + `"}`)
	if _, err = w.Append(ctx, start); err != nil {
		t.Fatal(err)
	}
	if _, err = w.Append(ctx, sessions.Entry{Kind: "message", ID: rid + "-assistant", ParentID: sessions.HistoryFromEntries(entries).ActiveBranch, Message: json.RawMessage(`{"role":"assistant","content":"done"}`)}); err != nil {
		t.Fatal(err)
	}
	if ended {
		end, _ := sessions.RunEndEntry(rid, sessions.RunOutcome{Status: "completed"})
		if _, err = w.Append(ctx, end); err != nil {
			t.Fatal(err)
		}
	}
}

func TestRunnerFinalizationKeepsSourceAndCommitsMemoryOnce(t *testing.T) {
	c, writes := finalizationFixture(t)
	ctx := context.Background()
	appendFinalizationRun(t, c, "r1", true)
	if err := c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	appendFinalizationRun(t, c, "r2", true)
	generate := func(context.Context, consumer.Finalization) (consumer.FinalizationResult, error) {
		return consumer.FinalizationResult{Records: []sessions.Entry{{Kind: "post_chat_followup"}}, Data: json.RawMessage(`{"title":"标题","assistant_entry_id":"r1-assistant","feedback_eligible":true,"memory_operations":[{"action":"add","type":"experience","content":"经验","source_session":"s1","user_id":"u","scope":"user","owner":"u"}]}`)}, nil
	}
	f := NewRunnerFinalizer(c, writes, generate)
	for range 2 {
		if err := f.Process(ctx, "s1", "r1"); err != nil {
			t.Fatal(err)
		}
	}
	var title string
	var eligible sql.NullString
	var memories int
	if err := c.DB.QueryRow(`SELECT intent,feedback_eligible_entry_id FROM sessions`).Scan(&title, &eligible); err != nil {
		t.Fatal(err)
	}
	if err := c.DB.QueryRow(`SELECT COUNT(*) FROM memories`).Scan(&memories); err != nil {
		t.Fatal(err)
	}
	if title != "标题" || eligible.Valid || memories != 1 {
		t.Fatalf("title=%s feedback=%+v memories=%d", title, eligible, memories)
	}
	h, err := sessions.ReadRootHistoryAt(c.Workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range h.Entries {
		if e.Kind == "post_chat_followup" {
			t.Fatal("stale suggestions appended")
		}
	}
}

func TestRunnerStartClearsPriorFeedback(t *testing.T) {
	for _, pg := range []bool{false, true} {
		for _, outcome := range []string{"empty-followup", "failed-followup", "manual-compaction"} {
			t.Run(fmt.Sprintf("pg=%v/%s", pg, outcome), func(t *testing.T) {
				c, writes := finalizationFixtureDB(t, pg)
				ctx := context.Background()
				appendFinalizationRun(t, c, "r1", true)
				if err := c.Consume(ctx, "s1"); err != nil {
					t.Fatal(err)
				}
				f := NewRunnerFinalizer(c, writes, func(context.Context, consumer.Finalization) (consumer.FinalizationResult, error) {
					return consumer.FinalizationResult{Data: json.RawMessage(`{"assistant_entry_id":"r1-assistant","feedback_eligible":true}`)}, nil
				})
				if err := f.Process(ctx, "s1", "r1"); err != nil {
					t.Fatal(err)
				}
				assertState := func(wantStatus string, wantFeedback bool) {
					t.Helper()
					var status string
					var feedback sql.NullString
					if err := c.DB.QueryRow(`SELECT status,feedback_eligible_entry_id FROM sessions WHERE id='s1'`).Scan(&status, &feedback); err != nil {
						t.Fatal(err)
					}
					if status != wantStatus || feedback.Valid != wantFeedback || (feedback.Valid && feedback.String != "r1-assistant") {
						t.Fatalf("status=%s feedback=%+v want=%s/%v", status, feedback, wantStatus, wantFeedback)
					}
				}
				assertState("completed", true)
				compaction := outcome == "manual-compaction"
				spec := json.RawMessage(`{"branch_tip":"r1-assistant"}`)
				if compaction {
					spec = json.RawMessage(`{"branch_tip":"r1-assistant","start_reason":"manual-compaction"}`)
				}
				w, err := sessions.OpenWriter(c.Workspace, "s1", nil)
				if err != nil {
					t.Fatal(err)
				}
				defer w.Close()
				start, _ := sessions.RunStartEntry("r2", spec)
				if _, err = w.Append(ctx, start); err != nil {
					t.Fatal(err)
				}
				if err = c.Consume(ctx, "s1"); err != nil {
					t.Fatal(err)
				}
				if compaction {
					assertState("completed", true)
				} else {
					assertState("running", false)
					if _, err = w.Append(ctx, sessions.Entry{Kind: "message", ID: "r2-assistant", ParentID: "r1-assistant", Message: json.RawMessage(`{"role":"assistant","content":"new answer"}`)}); err != nil {
						t.Fatal(err)
					}
				}
				end, _ := sessions.RunEndEntry("r2", sessions.RunOutcome{Status: "completed", CompactionRun: compaction})
				if _, err = w.Append(ctx, end); err != nil {
					t.Fatal(err)
				}
				w.Close()
				if err = c.Consume(ctx, "s1"); err != nil {
					t.Fatal(err)
				}
				assertState("completed", compaction)
				f = NewRunnerFinalizer(c, writes, func(context.Context, consumer.Finalization) (consumer.FinalizationResult, error) {
					if outcome == "failed-followup" {
						return consumer.FinalizationResult{}, errors.New("followup unavailable")
					}
					return consumer.FinalizationResult{}, nil
				})
				if err = f.Process(ctx, "s1", "r2"); (err != nil) != (outcome == "failed-followup") {
					t.Fatalf("finalization error=%v", err)
				}
				assertState("completed", compaction)
				// Repeated consumption cannot restore old feedback or clear a
				// completed answer's eligibility after manual compaction.
				if err = c.Consume(ctx, "s1"); err != nil {
					t.Fatal(err)
				}
				assertState("completed", compaction)
			})
		}
	}
}

func TestRunnerFinalizationSkipsAbandonedBranch(t *testing.T) {
	c, writes := finalizationFixture(t)
	ctx := context.Background()
	appendFinalizationRun(t, c, "r1", true)
	if err := c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	w, err := sessions.OpenWriter(c.Workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = w.Append(ctx, sessions.Entry{Kind: "rewind_marker", TargetID: "", Extra: map[string]json.RawMessage{"leaf_id": json.RawMessage(`""`)}}); err != nil {
		t.Fatal(err)
	}
	w.Close()
	calls := 0
	f := NewRunnerFinalizer(c, writes, func(context.Context, consumer.Finalization) (consumer.FinalizationResult, error) {
		calls++
		return consumer.FinalizationResult{}, nil
	})
	if err = f.Process(ctx, "s1", "r1"); err != nil {
		t.Fatal(err)
	}
	if calls != 0 {
		t.Fatalf("generated abandoned branch %d times", calls)
	}
}

func TestPostgresRunnerFinalizationAtomicEffects(t *testing.T) {
	c, writes := finalizationFixtureDB(t, true)
	ctx := context.Background()
	appendFinalizationRun(t, c, "r1", true)
	if err := c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	generated := 0
	f := NewRunnerFinalizer(c, writes, func(context.Context, consumer.Finalization) (consumer.FinalizationResult, error) {
		generated++
		return consumer.FinalizationResult{Records: []sessions.Entry{{Kind: "post_chat_followup"}}, Data: json.RawMessage(`{"title":"标题","assistant_entry_id":"r1-assistant","feedback_eligible":true,"memory_operations":[{"action":"add","type":"experience","content":"经验","source_session":"s1","user_id":"u","scope":"user","owner":"u"}]}`)}, nil
	})
	apply := f.ApplyTx
	f.ApplyTx = func(ctx context.Context, tx *sql.Tx, job consumer.Finalization, result consumer.FinalizationResult) error {
		if err := apply(ctx, tx, job, result); err != nil {
			return err
		}
		return errors.New("crash before effects commit")
	}
	if err := f.Process(ctx, "s1", "r1"); err == nil {
		t.Fatal("expected rollback")
	}
	var count int
	var title string
	if err := c.DB.QueryRow(`SELECT COUNT(*) FROM memories`).Scan(&count); err != nil || count != 0 {
		t.Fatalf("memory rollback: %d %v", count, err)
	}
	if err := c.DB.QueryRow(`SELECT intent FROM sessions`).Scan(&title); err != nil || title != "" {
		t.Fatalf("title rollback: %q %v", title, err)
	}
	f.ApplyTx = apply
	for range 2 {
		if err := f.Process(ctx, "s1", "r1"); err != nil {
			t.Fatal(err)
		}
	}
	if err := c.DB.QueryRow(`SELECT COUNT(*) FROM memories`).Scan(&count); err != nil || count != 1 {
		t.Fatalf("memories: %d %v", count, err)
	}
	if err := c.DB.QueryRow(`SELECT COUNT(*) FROM session_memory_index_pending`).Scan(&count); err != nil || count != 1 {
		t.Fatalf("vector jobs: %d %v", count, err)
	}
	if generated != 1 {
		t.Fatalf("generated=%d", generated)
	}
}

func TestRunnerMemoryReplacementResolvesStagedIDs(t *testing.T) {
	c, writes := finalizationFixture(t)
	ctx := context.Background()
	appendFinalizationRun(t, c, "r1", true)
	if err := c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	f := NewRunnerFinalizer(c, writes, func(context.Context, consumer.Finalization) (consumer.FinalizationResult, error) {
		return consumer.FinalizationResult{Data: json.RawMessage(`{"memory_operations":[{"action":"add","type":"experience","content":"初稿","source_session":"s1","user_id":"u","scope":"user","owner":"u"},{"action":"replace","target_memory_id":-1,"type":"experience","content":"修订经验","source_session":"s1","user_id":"u","scope":"user","owner":"u"}]}`)}, nil
	})
	if err := f.Process(ctx, "s1", "r1"); err != nil {
		t.Fatal(err)
	}
	var active int
	var content string
	if err := c.DB.QueryRow(`SELECT COUNT(*) FROM memories WHERE NOT disabled`).Scan(&active); err != nil {
		t.Fatal(err)
	}
	if err := c.DB.QueryRow(`SELECT content FROM memories WHERE NOT disabled`).Scan(&content); err != nil {
		t.Fatal(err)
	}
	if active != 1 || content != "修订经验" {
		t.Fatalf("active=%d content=%s", active, content)
	}
}

func TestRunnerEndAfterRewindKeepsSelectedBranchState(t *testing.T) {
	c, _ := finalizationFixture(t)
	ctx := context.Background()
	w, err := sessions.OpenWriter(c.Workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	start1, _ := sessions.RunStartEntry("r1", json.RawMessage(`{"branch_tip":""}`))
	end1, _ := sessions.RunEndEntry("r1", sessions.RunOutcome{Status: "waiting_for_input"})
	start2, _ := sessions.RunStartEntry("r2", json.RawMessage(`{"branch_tip":"old"}`))
	end2, _ := sessions.RunEndEntry("r2", sessions.RunOutcome{Status: "completed"})
	for _, e := range []sessions.Entry{start1, {Kind: "message", ID: "old", Message: json.RawMessage(`{"role":"assistant","content":"question"}`)}, end1, start2, {Kind: "message", ID: "abandoned", ParentID: "old", Message: json.RawMessage(`{"role":"assistant","content":"abandoned"}`)}, {Kind: "rewind_marker", TargetID: "old"}, end2} {
		if _, err = w.Append(ctx, e); err != nil {
			t.Fatal(err)
		}
	}
	w.Close()
	if err = c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	var status, rid string
	if err = c.DB.QueryRow(`SELECT status FROM sessions`).Scan(&status); err != nil {
		t.Fatal(err)
	}
	if err = c.DB.QueryRow(`SELECT run_id FROM session_pending_finalization`).Scan(&rid); err != nil {
		t.Fatal(err)
	}
	if status != "waiting_for_input" || rid != "r1" {
		t.Fatalf("status=%s finalization=%s", status, rid)
	}
}

func TestRunnerFinalizationChecksLatestUserBeforeAssistantArrives(t *testing.T) {
	for _, tc := range []struct {
		name         string
		content      json.RawMessage
		wantFollowup bool
	}{
		{"user-text", json.RawMessage(`"new question"`), false},
		{"user-parts", json.RawMessage(`[{"type":"text","text":"new question"}]`), false},
		{"system-notification", json.RawMessage(`"<system-notification>background done</system-notification>"`), true},
		{"system-reminder-parts", json.RawMessage(`[{"type":"text","text":" <system-reminder>remember context</system-reminder> "}]`), true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, writes := finalizationFixture(t)
			ctx := context.Background()
			w, err := sessions.OpenWriter(c.Workspace, "s1", nil)
			if err != nil {
				t.Fatal(err)
			}
			start, _ := sessions.RunStartEntry("r1", json.RawMessage(`{"branch_tip":""}`))
			end, _ := sessions.RunEndEntry("r1", sessions.RunOutcome{Status: "completed"})
			for _, e := range []sessions.Entry{start,
				{Kind: "message", ID: "user1", LoopName: "root", Message: json.RawMessage(`{"role":"user","content":"first question"}`)},
				{Kind: "message", ID: "assistant1", ParentID: "user1", LoopName: "root", Message: json.RawMessage(`{"role":"assistant","content":"first answer"}`)}, end} {
				if _, err = w.Append(ctx, e); err != nil {
					t.Fatal(err)
				}
			}
			w.Close()
			if err = c.Consume(ctx, "s1"); err != nil {
				t.Fatal(err)
			}
			f := NewRunnerFinalizer(c, writes, func(context.Context, consumer.Finalization) (consumer.FinalizationResult, error) {
				// The followup request was made before the next input. Its old
				// assistant is still the last assistant while the next LLM waits.
				w, err := sessions.OpenWriter(c.Workspace, "s1", nil)
				if err != nil {
					return consumer.FinalizationResult{}, err
				}
				defer w.Close()
				message, _ := json.Marshal(map[string]any{"role": "user", "content": tc.content})
				_, err = w.Append(ctx, sessions.Entry{Kind: "message", ID: "user2", ParentID: "assistant1", LoopName: "root", Message: message})
				return consumer.FinalizationResult{Records: []sessions.Entry{{Kind: "post_chat_followup"}}, Data: json.RawMessage(`{"title":"kept title","user_entry_id":"user1","assistant_entry_id":"assistant1","feedback_eligible":true}`)}, err
			})
			if err = f.Process(ctx, "s1", "r1"); err != nil {
				t.Fatal(err)
			}
			var title string
			var feedback sql.NullString
			if err = c.DB.QueryRow(`SELECT intent,feedback_eligible_entry_id FROM sessions WHERE id='s1'`).Scan(&title, &feedback); err != nil {
				t.Fatal(err)
			}
			if title != "kept title" || feedback.Valid != tc.wantFollowup {
				t.Fatalf("title=%q feedback=%+v", title, feedback)
			}
			h, err := sessions.ReadRootMetadataAt(c.Workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			followups := 0
			for _, e := range h.Entries {
				if e.Kind == "post_chat_followup" {
					followups++
				}
			}
			if (followups == 1) != tc.wantFollowup {
				t.Fatalf("followups=%d want=%v", followups, tc.wantFollowup)
			}
		})
	}
}
