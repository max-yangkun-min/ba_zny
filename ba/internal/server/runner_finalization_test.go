package server

import (
	"context"
	"database/sql"
	"database/sql/driver"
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
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/redis/go-redis/v9"
	_ "modernc.org/sqlite"
)

func finalizationFixture(t *testing.T) (consumer.Consumer, runner.HistoryWrites) {
	return finalizationFixtureDB(t, false)
}

func finalizationFixtureDB(t *testing.T, pg bool, wrap ...func(driver.Connector) driver.Connector) (consumer.Consumer, runner.HistoryWrites) {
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
		connector := stdlib.GetConnector(*config)
		if len(wrap) > 0 {
			connector = wrap[0](connector)
		}
		db = sql.OpenDB(connector)
	} else {
		var err error
		db, err = sql.Open("sqlite", filepath.Join(t.TempDir(), "finalize.db"))
		if err != nil {
			t.Fatal(err)
		}
		if len(wrap) > 0 {
			connector := finalizationDSNConnector{db.Driver(), filepath.Join(t.TempDir(), "wrapped.db")}
			db.Close()
			db = sql.OpenDB(wrap[0](connector))
		}
	}
	t.Cleanup(func() { db.Close() })
	for _, q := range []string{
		`CREATE TABLE sessions(id TEXT PRIMARY KEY,user_id TEXT,status TEXT,updated_at TEXT,intent TEXT,feedback_eligible_entry_id TEXT,initiator TEXT)`,
		`INSERT INTO sessions VALUES('s1','u','created','','',NULL,NULL)`,
		`CREATE TABLE session_search_documents(session_id TEXT PRIMARY KEY,user_id TEXT NOT NULL,body TEXT NOT NULL,history_signature TEXT NOT NULL,indexed_at TEXT NOT NULL)`,
		`CREATE TABLE memories(id INTEGER PRIMARY KEY,type TEXT,content TEXT,source_session TEXT,user_id TEXT,skill_name TEXT,created_at TEXT,updated_at TEXT,record_type TEXT,scope TEXT,owner TEXT,topic TEXT,write_reason TEXT,disabled BOOLEAN DEFAULT FALSE,superseded_by INTEGER,hit_count INTEGER NOT NULL DEFAULT 0,last_hit_at TEXT,mem0_id TEXT)`,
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
	start, _ := sessions.RunStartEntry(rid, json.RawMessage(`{"mode":"executing"}`))
	start.Extra["run_spec"] = json.RawMessage(`{"mode":"executing","branch_tip":"` + sessions.HistoryFromEntries(entries).ActiveBranch + `"}`)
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

func TestRunnerFinalizationIgnoresSourceTitleAndDiscardsStaleEffects(t *testing.T) {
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
	if title != "" || eligible.Valid || memories != 0 {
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

func TestRunnerFinalizationPythonProjectWire(t *testing.T) {
	data, err := os.ReadFile("../runner/testdata/finalization_project.json")
	if err != nil {
		t.Fatal(err)
	}
	var samples map[string]json.RawMessage
	if err = json.Unmarshal(data, &samples); err != nil {
		t.Fatal(err)
	}
	for _, pg := range []bool{false, true} {
		for name, sample := range samples {
			for _, stale := range []bool{false, true} {
				t.Run(fmt.Sprintf("pg=%v/%s/stale=%v", pg, name, stale), func(t *testing.T) {
					c, writes := finalizationFixtureDB(t, pg)
					ctx := context.Background()
					if _, err := c.DB.Exec(`CREATE TABLE agent_board_project(id INTEGER PRIMARY KEY,name TEXT); INSERT INTO agent_board_project VALUES(42,'')`); err != nil {
						t.Fatal(err)
					}
					w, err := sessions.OpenWriter(c.Workspace, "s1", nil)
					if err != nil {
						t.Fatal(err)
					}
					_, err = w.Append(ctx, sessions.Entry{Kind: "message", ID: "user", Message: json.RawMessage(`{"role":"user","content":"build an app"}`)})
					w.Close()
					if err != nil {
						t.Fatal(err)
					}
					appendFinalizationRun(t, c, "r1", true)
					if err = c.Consume(ctx, "s1"); err != nil {
						t.Fatal(err)
					}
					if stale {
						w, err = sessions.OpenWriter(c.Workspace, "s1", nil)
						if err != nil {
							t.Fatal(err)
						}
						_, err = w.Append(ctx, sessions.Entry{Kind: "message", ID: "next-user", ParentID: "r1-assistant", Message: json.RawMessage(`{"role":"user","content":"next question"}`)})
						w.Close()
						if err != nil {
							t.Fatal(err)
						}
					}
					generated := 0
					f := NewRunnerFinalizer(c, writes, func(context.Context, consumer.Finalization) (consumer.FinalizationResult, error) {
						generated++
						return consumer.FinalizationResult{Data: sample}, nil
					})
					filter := f.Filter
					f.Filter = func(ctx context.Context, job consumer.Finalization, out consumer.FinalizationResult) (consumer.FinalizationResult, error) {
						out, err := filter(ctx, job, out)
						if err == nil && stale {
							var fields map[string]json.RawMessage
							if err = json.Unmarshal(out.Data, &fields); err != nil {
								return out, err
							}
							want := "null"
							if name == "with_project" {
								want = "42"
							}
							if string(fields["project_id"]) != want {
								t.Errorf("filtered project_id=%s want=%s", fields["project_id"], want)
							}
						}
						return out, err
					}
					for range 2 {
						if err = f.Process(ctx, "s1", "r1"); err != nil {
							t.Fatal(err)
						}
					}
					var title, projectTitle string
					var feedback sql.NullString
					if err = c.DB.QueryRow(`SELECT intent,feedback_eligible_entry_id FROM sessions WHERE id='s1'`).Scan(&title, &feedback); err != nil {
						t.Fatal(err)
					}
					if err = c.DB.QueryRow(`SELECT name FROM agent_board_project WHERE id=42`).Scan(&projectTitle); err != nil {
						t.Fatal(err)
					}
					wantProjectTitle := ""
					if name == "with_project" {
						wantProjectTitle = "项目标题"
					}
					var pending int
					if err = c.DB.QueryRow(`SELECT COUNT(*) FROM session_pending_finalization`).Scan(&pending); err != nil {
						t.Fatal(err)
					}
					if title != "" || projectTitle != wantProjectTitle || feedback.Valid == stale || pending != 0 || generated != 1 {
						t.Fatalf("title=%q project=%q feedback=%+v pending=%d generated=%d", title, projectTitle, feedback, pending, generated)
					}
				})
			}
		}
	}
}

func TestRunnerRewindClearsFeedbackBetweenCompletedRuns(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(fmt.Sprintf("pg=%v", pg), func(t *testing.T) {
			c, writes := finalizationFixtureDB(t, pg)
			ctx := context.Background()
			appendFinalizationRun(t, c, "r1", true)
			appendFinalizationRun(t, c, "r2", true)
			if err := c.Consume(ctx, "s1"); err != nil {
				t.Fatal(err)
			}
			f := NewRunnerFinalizer(c, writes, func(context.Context, consumer.Finalization) (consumer.FinalizationResult, error) {
				return consumer.FinalizationResult{Data: json.RawMessage(`{"assistant_entry_id":"r2-assistant","feedback_eligible":true}`)}, nil
			})
			if err := f.Process(ctx, "s1", "r2"); err != nil {
				t.Fatal(err)
			}
			assertState := func(wantFeedback bool) {
				t.Helper()
				var status string
				var feedback sql.NullString
				if err := c.DB.QueryRow(`SELECT status,feedback_eligible_entry_id FROM sessions WHERE id='s1'`).Scan(&status, &feedback); err != nil {
					t.Fatal(err)
				}
				if status != "completed" || feedback.Valid != wantFeedback || (feedback.Valid && feedback.String != "r2-assistant") {
					t.Fatalf("status=%s feedback=%+v wantFeedback=%v", status, feedback, wantFeedback)
				}
			}
			assertState(true)
			w, err := sessions.OpenWriter(c.Workspace, "s1", nil)
			if err != nil {
				t.Fatal(err)
			}
			_, err = w.Append(ctx, sessions.Entry{Kind: "rewind_marker", TargetID: "r1-assistant"})
			w.Close()
			if err != nil {
				t.Fatal(err)
			}
			for range 2 {
				if err = c.Consume(ctx, "s1"); err != nil {
					t.Fatal(err)
				}
				assertState(false)
			}
		})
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
	if _, err := c.DB.Exec(`INSERT INTO session_memory_index_pending(memory_id,payload) VALUES(99,'{"delete_mem0_id":"old-vector"}')`); err != nil {
		t.Fatal(err)
	}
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
	var payload string
	if err := c.DB.QueryRow(`SELECT payload FROM session_memory_index_pending WHERE memory_id=99`).Scan(&payload); err != nil || payload != `{"delete_mem0_id":"old-vector"}` {
		t.Fatalf("legacy vector job: %q %v", payload, err)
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
			if title != "" || feedback.Valid != tc.wantFollowup {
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

func TestConsumerProjectsExternalizedPlanningSummary(t *testing.T) {
	c, _ := finalizationFixture(t)
	if _, err := c.DB.Exec(`ALTER TABLE sessions ADD COLUMN plan_summary TEXT`); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	w, err := sessions.OpenWriter(c.Workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	summary := strings.Repeat("business plan ", 1000)
	message, _ := json.Marshal(map[string]string{"content": "<planning-summary>" + summary + "</planning-summary>"})
	entry, err := w.AppendExternalized(ctx, sessions.Entry{Kind: "planning_summary", Message: message})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(entry.Message), "__FILE__:") {
		t.Fatal("summary was not externalized")
	}
	if err := c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	var projected string
	if err := c.DB.QueryRow(`SELECT plan_summary FROM sessions WHERE id='s1'`).Scan(&projected); err != nil || projected != strings.TrimSpace(summary) {
		t.Fatalf("projected summary length=%d err=%v", len(projected), err)
	}
}

func TestPostgresRecoveryOrdersSharedMemoryAcrossRuns(t *testing.T) {
	c, _ := finalizationFixtureDB(t, true)
	if _, err := c.DB.Exec(`INSERT INTO sessions(id,status) VALUES('s2','created'); INSERT INTO memories(id,hit_count) VALUES(1,0),(2,0)`); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	for index, sid := range []string{"s1", "s2"} {
		for _, dir := range []string{"workspace", ".blade/history"} {
			if err := os.MkdirAll(filepath.Join(c.Workspace, sid, dir), 0700); err != nil {
				t.Fatal(err)
			}
		}
		w, err := sessions.OpenWriter(c.Workspace, sid, nil)
		if err != nil {
			t.Fatal(err)
		}
		for step, id := range [][]int64{{1, 2}, {2, 1}}[index] {
			raw, _ := json.Marshal([]int64{id, id})
			if _, err = w.Append(ctx, sessions.Entry{Kind: "step_start", ID: fmt.Sprint(step), Extra: map[string]json.RawMessage{"memory_hit_ids": raw}}); err != nil {
				t.Fatal(err)
			}
		}
		if err = w.Close(); err != nil {
			t.Fatal(err)
		}
	}
	entered, release := make(chan struct{}, 2), make(chan struct{})
	original := c.ApplyTx
	c.ApplyTx = func(ctx context.Context, tx *sql.Tx, sid string, entry sessions.Entry, metadata func() (sessions.History, error)) error {
		if err := original(ctx, tx, sid, entry, metadata); err != nil {
			return err
		}
		if entry.ID == "0" {
			entered <- struct{}{}
			select {
			case <-release:
			case <-ctx.Done():
				return ctx.Err()
			}
		}
		return nil
	}
	results := make(chan error, 2)
	for _, sid := range []string{"s1", "s2"} {
		go func() { results <- c.Consume(ctx, sid) }()
	}
	for range 2 {
		select {
		case <-entered:
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
	}
	close(release)
	for range 2 {
		if err := <-results; err != nil {
			t.Fatal(err)
		}
	}
	for _, sid := range []string{"s1", "s2"} {
		if err := c.Consume(ctx, sid); err != nil {
			t.Fatal(err)
		}
	}

	for _, id := range []int64{1, 2} {
		var count int
		if err := c.DB.QueryRow(`SELECT hit_count FROM memories WHERE id=$1`, id).Scan(&count); err != nil || count != 2 {
			t.Fatalf("memory %d count=%d err=%v", id, count, err)
		}
	}
}

type failingFinalizationQuery struct{ err error }

func (q failingFinalizationQuery) GenerateFinalization(context.Context, any, any) error { return q.err }

func TestFinalizationQueryErrorClassification(t *testing.T) {
	c, writes := finalizationFixture(t)
	t.Run("deferred-409", func(t *testing.T) {
		f := NewRunnerFinalizerWithQuery(c, writes, failingFinalizationQuery{&serverapi.StatusError{Code: 409, Body: `{"detail":"idle wait"}`}}, nil)
		_, err := f.Generate(context.Background(), consumer.Finalization{SessionID: "s1"})
		if !errors.Is(err, ErrMemoryNotReady) || !errors.Is(err, consumer.ErrFinalizationDeferred) {
			t.Fatalf("expected ErrMemoryNotReady / ErrFinalizationDeferred, got %v", err)
		}
	})
	for _, tc := range []struct {
		name      string
		code      int
		body      string
		category  string
		retryable bool
	}{
		{"model_not_found", 503, `{"detail":{"category":"model_not_found","retryable":false}}`, "model_not_found", false},
		{"context_length_exceeded", 503, `{"detail":{"category":"context_length_exceeded","retryable":false}}`, "context_length_exceeded", false},
		{"image_input_unsupported", 503, `{"detail":{"category":"image_input_unsupported","retryable":false}}`, "image_input_unsupported", false},
		{"incomplete_stream", 503, `{"detail":{"category":"incomplete_stream","retryable":true}}`, "incomplete_stream", true},
		{"rate_limit", 503, `{"detail":{"category":"rate_limit","retryable":true}}`, "rate_limit", true},
		{"upstream_unavailable", 503, `{"detail":{"category":"upstream_unavailable","retryable":true}}`, "upstream_unavailable", true},
		{"plain_401", 401, `{"detail":"Unauthorized secret"}`, "authentication", false},
		{"plain_403", 403, `{"detail":"Forbidden"}`, "authentication", false},
		{"plain_413", 413, `Payload Too Large`, "context_length_exceeded", false},
		{"plain_422", 422, `{"detail":"Invalid finalization source"}`, "invalid_request", false},
		{"plain_500", 500, `Internal Server Error`, "upstream_unavailable", true},
		{"plain_502", 502, `Bad Gateway`, "upstream_unavailable", true},
		{"plain_504", 504, `{"detail":"Finalization generation timed out"}`, "timeout", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := NewRunnerFinalizerWithQuery(c, writes, failingFinalizationQuery{&serverapi.StatusError{Code: tc.code, Body: tc.body}}, nil)
			_, err := f.Generate(context.Background(), consumer.Finalization{SessionID: "s1"})
			var classified *consumer.FinalizationFailure
			if !errors.As(err, &classified) || classified.Category != tc.category || classified.Retryable != tc.retryable {
				t.Fatalf("classification=%v, want category=%s retryable=%v", err, tc.category, tc.retryable)
			}
			if strings.Contains(err.Error(), "secret") {
				t.Fatalf("error leaked body secret: %v", err)
			}
		})
	}
}
