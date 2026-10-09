package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/consumer"
)

func TestRunnerMessageLessFailureKeepsTerminalStatus(t *testing.T) {
	for _, pg := range []bool{false, true} {
		for _, tc := range []struct {
			prior  bool
			status string
		}{{false, "failed"}, {true, "failed"}, {false, "interrupted"}, {true, "interrupted"}} {
			t.Run(fmt.Sprintf("pg=%v/prior=%v/%s", pg, tc.prior, tc.status), func(t *testing.T) {
				c, writes := finalizationFixtureDB(t, pg)
				ctx := context.Background()
				if tc.prior {
					appendFinalizationRun(t, c, "r1", true)
				}
				if err := writes.Queue.Init(ctx); err != nil {
					t.Fatal(err)
				}
				if _, err := writes.Queue.SubmitRun(ctx, runner.RunRequest{SessionID: "s1", RunID: "empty-run", UserID: "u", Kind: "start"}); err != nil {
					t.Fatal(err)
				}
				claims, err := writes.Queue.ClaimNew(ctx, "runner", 1)
				if err != nil || len(claims) != 1 {
					t.Fatalf("claims=%v error=%v", claims, err)
				}
				if tc.status == "failed" {
					err = writes.Queue.FailClaim(ctx, c.Workspace, claims[0], "delivery rejected")
				} else {
					var handle *runner.RunHandle
					handle, err = writes.Queue.StartClaim(ctx, c.Workspace, "runner", 1, claims[0], json.RawMessage(`{"session_id":"s1"}`))
					if err == nil && handle == nil {
						t.Fatal("missing run handle")
					}
					if err == nil {
						err = handle.End(ctx, "interrupted", "user_stop")
					}
				}
				if err != nil {
					t.Fatal(err)
				}
				for range 2 {
					if err = c.Consume(ctx, "s1"); err != nil {
						t.Fatal(err)
					}
					var status string
					if err = c.DB.QueryRow(`SELECT status FROM sessions WHERE id='s1'`).Scan(&status); err != nil || status != tc.status {
						t.Fatalf("status=%s error=%v", status, err)
					}
				}
				var pending int
				if err = c.DB.QueryRow(`SELECT COUNT(*) FROM session_pending_finalization WHERE run_id='empty-run'`).Scan(&pending); err != nil || pending != 0 {
					t.Fatalf("message-less finalization count=%d error=%v", pending, err)
				}
			})
		}
	}
}

func TestRunnerMemoryRechecksActiveRunBeforeEffects(t *testing.T) {
	for _, pg := range []bool{false, true} {
		for _, tc := range []struct{ moment, next string }{
			{"generation", "running"}, {"generation", "completed"},
			{"effects", "running"}, {"retry", "failed-without-message"},
			{"generation", "manual-compaction"}, {"generation", "unchanged"},
		} {
			t.Run(fmt.Sprintf("pg=%v/%s/%s", pg, tc.moment, tc.next), func(t *testing.T) {
				c, writes := finalizationFixtureDB(t, pg)
				ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				defer cancel()
				appendFinalizationRun(t, c, "r1", true)
				if err := c.Consume(ctx, "s1"); err != nil {
					t.Fatal(err)
				}
				f := NewRunnerFinalizer(c, writes, func(context.Context, consumer.Finalization) (consumer.FinalizationResult, error) {
					return consumer.FinalizationResult{NextTask: "memory"}, nil
				})
				if err := f.Process(ctx, "s1", "r1"); err != nil {
					t.Fatal(err)
				}
				if _, err := c.DB.Exec(`INSERT INTO memories(id,content,scope,owner) VALUES(10,'existing','user','u')`); err != nil {
					t.Fatal(err)
				}
				reached, resume := make(chan struct{}), make(chan struct{})
				pause := func() error {
					close(reached)
					select {
					case <-resume:
						return nil
					case <-ctx.Done():
						return ctx.Err()
					}
				}
				generated := 0
				f = NewRunnerFinalizer(c, writes, func(context.Context, consumer.Finalization) (consumer.FinalizationResult, error) {
					generated++
					if tc.moment == "generation" {
						if err := pause(); err != nil {
							return consumer.FinalizationResult{}, err
						}
					}
					return consumer.FinalizationResult{Data: json.RawMessage(`{"memory_operations":[{"action":"replace","target_memory_id":10,"type":"experience","content":"old snapshot","source_session":"s1","user_id":"u","scope":"user","owner":"u"}]}`)}, nil
				})
				apply := f.ApplyTx
				if tc.moment == "effects" {
					filter := f.Filter
					f.Filter = func(ctx context.Context, job consumer.Finalization, out consumer.FinalizationResult) (consumer.FinalizationResult, error) {
						out, err := filter(ctx, job, out)
						if err == nil {
							err = pause()
						}
						return out, err
					}
				}
				if tc.moment == "retry" {
					f.ApplyTx = func(context.Context, *sql.Tx, consumer.Finalization, consumer.FinalizationResult) error {
						return errors.New("effects interrupted")
					}
					if err := f.Process(ctx, "s1", "r1"); err == nil {
						t.Fatal("expected saved result with effects not committed")
					}
					f.ApplyTx = apply
					close(reached)
				}
				done := make(chan error, 1)
				if tc.moment != "retry" {
					go func() { done <- f.Process(ctx, "s1", "r1") }()
				}
				select {
				case <-reached:
				case <-ctx.Done():
					t.Fatal("finalization did not reach checkpoint")
				}
				if tc.next != "unchanged" {
					w, err := sessions.OpenWriter(c.Workspace, "s1", nil)
					if err != nil {
						t.Fatal(err)
					}
					compaction := tc.next == "manual-compaction"
					spec := json.RawMessage(`{"branch_tip":"r1-assistant"}`)
					if compaction {
						spec = json.RawMessage(`{"branch_tip":"r1-assistant","start_reason":"manual-compaction"}`)
					}
					start, _ := sessions.RunStartEntry("r2", spec)
					entries := []sessions.Entry{start}
					if tc.next == "completed" {
						entries = append(entries, sessions.Entry{Kind: "message", ID: "r2-assistant", ParentID: "r1-assistant", Message: json.RawMessage(`{"role":"assistant","content":"new answer"}`)})
					}
					if tc.next != "running" {
						status := "completed"
						if tc.next == "failed-without-message" {
							status = "failed"
						}
						end, _ := sessions.RunEndEntry("r2", sessions.RunOutcome{Status: status, CompactionRun: compaction})
						entries = append(entries, end)
					}
					for _, entry := range entries {
						if _, err = w.Append(ctx, entry); err != nil {
							t.Fatal(err)
						}
					}
					w.Close()
				}
				close(resume)
				if tc.moment == "retry" {
					done <- f.Process(ctx, "s1", "r1")
				}
				if err := <-done; err != nil {
					t.Fatal(err)
				}
				var count, indexes, pending int
				var disabled bool
				for query, dest := range map[string]any{
					`SELECT COUNT(*) FROM memories`:                                       &count,
					`SELECT COUNT(*) FROM session_memory_index_pending`:                   &indexes,
					`SELECT COUNT(*) FROM session_pending_finalization WHERE run_id='r1'`: &pending,
					`SELECT disabled FROM memories WHERE id=10`:                           &disabled,
				} {
					if err := c.DB.QueryRow(query).Scan(dest); err != nil {
						t.Fatal(err)
					}
				}
				want := 0
				if tc.next == "unchanged" || tc.next == "manual-compaction" {
					want = 1
				}
				if count != 1+want || indexes != want || disabled != (want == 1) || pending != 0 || generated != 1 {
					t.Fatalf("memories=%d indexes=%d disabled=%v pending=%d generated=%d wantEffects=%d", count, indexes, disabled, pending, generated, want)
				}
			})
		}
	}
}

func TestRunnerManualTitleDuringGenerationWinsCAS(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(fmt.Sprintf("pg=%v", pg), func(t *testing.T) {
			c, writes := finalizationFixtureDB(t, pg)
			ctx := context.Background()
			appendFinalizationRun(t, c, "r1", true)
			if err := c.Consume(ctx, "s1"); err != nil {
				t.Fatal(err)
			}
			generated := 0
			f := NewRunnerFinalizer(c, writes, func(context.Context, consumer.Finalization) (consumer.FinalizationResult, error) {
				generated++
				if _, err := c.DB.Exec(`UPDATE sessions SET intent='manual title' WHERE id='s1'`); err != nil {
					return consumer.FinalizationResult{}, err
				}
				return consumer.FinalizationResult{Data: json.RawMessage(`{"title":"automatic title"}`)}, nil
			})
			if err := f.Process(ctx, "s1", "r1"); err != nil {
				t.Fatal(err)
			}
			var title string
			if err := c.DB.QueryRow(`SELECT intent FROM sessions WHERE id='s1'`).Scan(&title); err != nil {
				t.Fatal(err)
			}
			if generated != 1 || title != "manual title" {
				t.Fatalf("generated=%d title=%q", generated, title)
			}
		})
	}
}

func TestRunnerPlanningSummaryCommitsWithConsumption(t *testing.T) {
	c, _ := finalizationFixture(t)
	ctx := context.Background()
	if _, err := c.DB.Exec(`ALTER TABLE sessions ADD COLUMN plan_summary TEXT`); err != nil {
		t.Fatal(err)
	}
	w, err := sessions.OpenWriter(c.Workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = w.Append(ctx, sessions.Entry{Kind: "planning_summary", ID: "plan-summary", Message: json.RawMessage(`{"role":"user","content":"<planning-summary>\nApproved plan\n</planning-summary>"}`)}); err != nil {
		t.Fatal(err)
	}
	w.Close()
	for range 2 {
		if err = c.Consume(ctx, "s1"); err != nil {
			t.Fatal(err)
		}
	}
	var summary string
	if err = c.DB.QueryRow(`SELECT plan_summary FROM sessions WHERE id='s1'`).Scan(&summary); err != nil || summary != "Approved plan" {
		t.Fatalf("summary=%q error=%v", summary, err)
	}
}

func TestRunnerInitiatorAndMemoryHitsCommitOnlyWithConsumption(t *testing.T) {
	for _, headless := range []bool{false, true} {
		t.Run(fmt.Sprintf("headless=%v", headless), func(t *testing.T) {
			c, _ := finalizationFixture(t)
			ctx := context.Background()
			if _, err := c.DB.Exec(`INSERT INTO memories(id,content,hit_count) VALUES(9,'recalled',0)`); err != nil {
				t.Fatal(err)
			}
			writer, err := sessions.OpenWriter(c.Workspace, "s1", nil)
			if err != nil {
				t.Fatal(err)
			}
			spec, _ := json.Marshal(map[string]any{"headless": headless})
			start, _ := sessions.RunStartEntry("r1", spec)
			step, _ := sessions.StepEntry("step_start", sessions.StepBoundary{RunID: "r1", StepIndex: 0, TurnID: "turn"})
			step.Extra["memory_hit_ids"] = json.RawMessage(`[9,9]`)
			for _, entry := range []sessions.Entry{start, step} {
				if _, err = writer.Append(ctx, entry); err != nil {
					t.Fatal(err)
				}
			}
			writer.Close()
			apply := c.ApplyTx
			c.ApplyTx = func(ctx context.Context, tx *sql.Tx, sid string, entry sessions.Entry, readMetadata func() (sessions.History, error)) error {
				if err := apply(ctx, tx, sid, entry, readMetadata); err != nil {
					return err
				}
				if entry.Kind == "step_start" {
					return errors.New("database transaction interrupted")
				}
				return nil
			}
			if err = c.Consume(ctx, "s1"); err == nil {
				t.Fatal("rollback fixture did not fail")
			}
			var hits int
			var initiator sql.NullString
			if err = c.DB.QueryRow(`SELECT hit_count FROM memories WHERE id=9`).Scan(&hits); err != nil || hits != 0 {
				t.Fatalf("hits escaped rollback: %d %v", hits, err)
			}
			if err = c.DB.QueryRow(`SELECT initiator FROM sessions WHERE id='s1'`).Scan(&initiator); err != nil || initiator.Valid {
				t.Fatalf("initiator escaped rollback: %+v %v", initiator, err)
			}
			c.ApplyTx = apply
			for range 2 {
				if err = c.Consume(ctx, "s1"); err != nil {
					t.Fatal(err)
				}
			}
			if err = c.DB.QueryRow(`SELECT hit_count FROM memories WHERE id=9`).Scan(&hits); err != nil || hits != 1 {
				t.Fatalf("duplicate hit: %d %v", hits, err)
			}
			want := "ui"
			if headless {
				want = "sdk"
			}
			if err = c.DB.QueryRow(`SELECT initiator FROM sessions WHERE id='s1'`).Scan(&initiator); err != nil || initiator.String != want {
				t.Fatalf("initiator=%+v want=%s error=%v", initiator, want, err)
			}
			writer, err = sessions.OpenWriter(c.Workspace, "s1", nil)
			if err != nil {
				t.Fatal(err)
			}
			spec, _ = json.Marshal(map[string]any{"headless": !headless})
			start, _ = sessions.RunStartEntry("r2", spec)
			if _, err = writer.Append(ctx, start); err != nil {
				t.Fatal(err)
			}
			writer.Close()
			if err = c.Consume(ctx, "s1"); err != nil {
				t.Fatal(err)
			}
			if err = c.DB.QueryRow(`SELECT initiator FROM sessions WHERE id='s1'`).Scan(&initiator); err != nil || initiator.String != want {
				t.Fatalf("later run changed initiator: %+v %v", initiator, err)
			}
		})
	}
}

func TestRunnerFollowupRejectsNewMessageLessRun(t *testing.T) {
	for _, pg := range []bool{false, true} {
		for _, moment := range []string{"before-generation", "generation", "after-filter", "retry"} {
			for _, next := range []string{"running", "failed", "completed", "interrupted", "manual-compaction", "unchanged"} {
				t.Run(fmt.Sprintf("pg=%v/%s/%s", pg, moment, next), func(t *testing.T) {
					c, writes := finalizationFixtureDB(t, pg)
					ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
					defer cancel()
					w, err := sessions.OpenWriter(c.Workspace, "s1", nil)
					if err != nil {
						t.Fatal(err)
					}
					start, _ := sessions.RunStartEntry("r1", json.RawMessage(`{"branch_tip":""}`))
					end, _ := sessions.RunEndEntry("r1", sessions.RunOutcome{Status: "completed"})
					for _, entry := range []sessions.Entry{start,
						{Kind: "message", ID: "r1-user", Message: json.RawMessage(`{"role":"user","content":"first question"}`)},
						{Kind: "message", ID: "r1-assistant", ParentID: "r1-user", Message: json.RawMessage(`{"role":"assistant","content":"first answer"}`)}, end} {
						if _, err := w.Append(ctx, entry); err != nil {
							t.Fatal(err)
						}
					}
					w.Close()
					if err := c.Consume(ctx, "s1"); err != nil {
						t.Fatal(err)
					}
					advance := func() {
						if next == "unchanged" {
							return
						}
						w, err := sessions.OpenWriter(c.Workspace, "s1", nil)
						if err != nil {
							t.Fatal(err)
						}
						defer w.Close()
						spec := json.RawMessage(`{"branch_tip":"r1-assistant"}`)
						compaction := next == "manual-compaction"
						if compaction {
							spec = json.RawMessage(`{"branch_tip":"r1-assistant","start_reason":"manual-compaction"}`)
						}
						start, _ := sessions.RunStartEntry("r2", spec)
						if _, err := w.Append(ctx, start); err != nil {
							t.Fatal(err)
						}
						if next != "running" {
							status := next
							if compaction {
								status = "completed"
							}
							end, _ := sessions.RunEndEntry("r2", sessions.RunOutcome{Status: status, CompactionRun: compaction})
							if _, err := w.Append(ctx, end); err != nil {
								t.Fatal(err)
							}
						}
					}
					if moment == "before-generation" {
						advance()
						if err := c.Consume(ctx, "s1"); err != nil {
							t.Fatal(err)
						}
					}
					wantTitle := "source title"
					if moment == "before-generation" {
						wantTitle = "user title"
						if _, err := c.DB.Exec(`UPDATE sessions SET intent='user title' WHERE id='s1'`); err != nil {
							t.Fatal(err)
						}
					}
					generated := 0
					f := NewRunnerFinalizer(c, writes, func(context.Context, consumer.Finalization) (consumer.FinalizationResult, error) {
						generated++
						if moment == "generation" {
							advance()
						}
						return consumer.FinalizationResult{Records: []sessions.Entry{{Kind: "post_chat_followup"}}, Data: json.RawMessage(`{"title":"source title","user_entry_id":"r1-user","assistant_entry_id":"r1-assistant","feedback_eligible":true}`)}, nil
					})
					if moment == "after-filter" {
						filter := f.Filter
						f.Filter = func(ctx context.Context, job consumer.Finalization, out consumer.FinalizationResult) (consumer.FinalizationResult, error) {
							out, err := filter(ctx, job, out)
							if err == nil {
								advance()
							}
							return out, err
						}
					}
					if moment == "retry" {
						apply := f.ApplyTx
						f.ApplyTx = func(context.Context, *sql.Tx, consumer.Finalization, consumer.FinalizationResult) error {
							return errors.New("effects failed")
						}
						if err := f.Process(ctx, "s1", "r1"); err == nil {
							t.Fatal("expected retry")
						}
						f.ApplyTx = apply
						advance()
						if err := c.Consume(ctx, "s1"); err != nil {
							t.Fatal(err)
						}
					}
					if err := f.Process(ctx, "s1", "r1"); err != nil {
						t.Fatal(err)
					}
					var title string
					var feedback sql.NullString
					var pending int
					if err := c.DB.QueryRow(`SELECT intent,feedback_eligible_entry_id FROM sessions WHERE id='s1'`).Scan(&title, &feedback); err != nil {
						t.Fatal(err)
					}
					if err := c.DB.QueryRow(`SELECT COUNT(*) FROM session_pending_finalization WHERE run_id='r1'`).Scan(&pending); err != nil {
						t.Fatal(err)
					}
					want := next == "unchanged" || next == "manual-compaction"
					if title != wantTitle || feedback.Valid != want || pending != 0 || generated != 1 {
						t.Fatalf("title=%q feedback=%+v pending=%d generated=%d wantFeedback=%v", title, feedback, pending, generated, want)
					}
					// R2 commands remain annotations of their original exchange; SQL
					// effects recheck after Submit. Already-stale Filter output is not sent.
					if moment == "before-generation" || moment == "generation" {
						h, err := sessions.ReadRootMetadataAt(c.Workspace, "s1")
						if err != nil {
							t.Fatal(err)
						}
						count := 0
						for _, e := range h.Entries {
							if e.Kind == "post_chat_followup" {
								count++
							}
						}
						if (count == 1) != want {
							t.Fatalf("followups=%d want=%v", count, want)
						}
					}
				})
			}
		}
	}
}

func TestRejectedAdmissionDoesNotChangeBusinessStateOrQueueFinalization(t *testing.T) {
	c, _ := finalizationFixture(t)
	ctx := context.Background()
	appendFinalizationRun(t, c, "existing", true)
	if err := c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	if _, err := c.DB.Exec(`DELETE FROM session_pending_finalization`); err != nil {
		t.Fatal(err)
	}
	writer, err := sessions.OpenWriter(c.Workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = writer.Append(ctx, sessions.Entry{Kind: "run_rejected", Extra: map[string]json.RawMessage{"run_id": json.RawMessage(`"rejected"`), "reason": json.RawMessage(`"busy"`)}}); err != nil {
		t.Fatal(err)
	}
	writer.Close()
	if err = c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	var status string
	var pending int
	if err = c.DB.QueryRow(`SELECT status FROM sessions WHERE id='s1'`).Scan(&status); err != nil || status != "completed" {
		t.Fatalf("rejection changed status=%s error=%v", status, err)
	}
	if err = c.DB.QueryRow(`SELECT COUNT(*) FROM session_pending_finalization`).Scan(&pending); err != nil || pending != 0 {
		t.Fatalf("rejected admission queued finalization=%d error=%v", pending, err)
	}
}
