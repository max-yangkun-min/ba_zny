package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/consumer"
)

// Start the actual next run exactly after the finalizer's source Filter, before
// Submit. Exercise both a held writer (queued append) and a released writer.
func TestRunnerFinalizationRejectsFollowupAfterFilter(t *testing.T) {
	for _, pg := range []bool{false, true} {
		for _, queued := range []bool{false, true} {
			t.Run(fmt.Sprintf("pg=%v/queued=%v", pg, queued), func(t *testing.T) {
				f, generated := effectsFinalizerFixture(t, pg, "followup")
				ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				defer cancel()
				claim := finalizationNextClaim(t, f.Writes.Queue)
				filter := f.Filter
				var held *runner.RunHandle
				f.Filter = func(ctx context.Context, job consumer.Finalization, out consumer.FinalizationResult) (consumer.FinalizationResult, error) {
					out, err := filter(ctx, job, out)
					if err != nil {
						return out, err
					}
					handle, err := f.Writes.Queue.StartClaim(ctx, f.Workspace, "runner", 1, claim, json.RawMessage(`{"branch_tip":"r1-assistant"}`))
					if err != nil {
						return out, err
					}
					if queued {
						held = handle
						t.Cleanup(func() {
							if held != nil {
								_ = held.End(context.Background(), "interrupted", "cleanup")
							}
						})
					} else {
						err = handle.End(ctx, "interrupted", "next ended without messages")
					}
					return out, err
				}
				err := f.Process(ctx, "s1", "r1")
				if queued {
					if !errors.Is(err, consumer.ErrFinalizationDeferred) {
						t.Fatalf("queued effects=%v", err)
					}
				} else if err != nil {
					t.Fatal(err)
				}
				// Release an active next run without draining: daemon recovery must reject
				// the same old queued command, even after the newer run has ended.
				if queued {
					if err = held.End(ctx, "interrupted", "next ended without messages"); err != nil {
						t.Fatal(err)
					}
					held = nil
				}
				if err = f.Writes.DrainIdle(ctx, "s1"); err != nil {
					t.Fatal(err)
				}
				f.Filter = filter
				if err = f.Process(ctx, "s1", "r1"); err != nil {
					t.Fatal(err)
				}
				h, err := sessions.ReadRootHistoryAt(f.Workspace, "s1")
				if err != nil {
					t.Fatal(err)
				}
				rejected := 0
				for _, e := range h.Entries {
					if e.Kind == "post_chat_followup" {
						t.Fatal("obsolete suggestions permanently appended after newer run")
					}
					if e.Kind == "history_write_result" && string(e.Extra["status"]) == `"stale_target"` {
						rejected++
					}
				}
				if rejected != 1 {
					t.Fatalf("rejections=%d", rejected)
				}
				var feedback, pending int
				if err = f.DB.QueryRow(`SELECT COUNT(*) FROM sessions WHERE feedback_eligible_entry_id IS NOT NULL`).Scan(&feedback); err != nil {
					t.Fatal(err)
				}
				if err = f.DB.QueryRow(`SELECT COUNT(*) FROM session_pending_finalization`).Scan(&pending); err != nil {
					t.Fatal(err)
				}
				if feedback != 0 || pending != 0 || *generated != 1 {
					t.Fatalf("feedback=%d pending=%d generated=%d", feedback, pending, *generated)
				}
			})
		}
	}
}
