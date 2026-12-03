package runner

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

func TestCapacityCoversPreparationAndReleasesOnEveryExit(t *testing.T) {
	for _, outcome := range []string{"completed", "waiting_for_input", "cancelled", "failed"} {
		t.Run(outcome, func(t *testing.T) {
			queue, cleanup := redisFixture(t)
			defer cleanup()
			workspace, _ := historyFixture(t)
			for _, path := range []string{"s2/.blade/history", "s2/workspace"} {
				if err := os.MkdirAll(filepath.Join(workspace, path), 0700); err != nil {
					t.Fatal(err)
				}
			}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			if err := queue.Init(ctx); err != nil {
				t.Fatal(err)
			}
			for _, sid := range []string{"s1", "s2"} {
				if _, err := queue.SubmitRun(ctx, RunRequest{SessionID: sid, UserID: "u", RunID: sid, Kind: "start"}); err != nil {
					t.Fatal(err)
				}
			}
			claims, err := queue.ClaimNew(ctx, "worker", 2)
			if err != nil || len(claims) != 2 {
				t.Fatalf("claims %v %v", claims, err)
			}
			firstCtx, cancelFirst := context.WithCancel(ctx)
			defer cancelFirst()
			entered, release := make(chan struct{}), make(chan struct{})
			type admission struct {
				handle *RunHandle
				err    error
			}
			done := make(chan admission, 1)
			go func() {
				handle, err := queue.StartClaim(firstCtx, workspace, "worker", 1, claims[0], json.RawMessage(`{"model":"test"}`), func(ctx context.Context, _ []sessions.Entry, _ *sessions.Writer) error {
					close(entered)
					select {
					case <-release:
						return nil
					case <-ctx.Done():
						return ctx.Err()
					}
				})
				done <- admission{handle, err}
			}()
			select {
			case <-entered:
			case failed := <-done:
				t.Fatalf("preparation failed early: %v", failed.err)
			case <-ctx.Done():
				t.Fatal("preparation never entered")
			}
			second, err := queue.StartClaim(ctx, workspace, "worker", 1, claims[1], json.RawMessage(`{"model":"test"}`))
			if second != nil {
				second.Close(ctx)
			}
			if !errors.Is(err, ErrUserLimit) {
				t.Fatalf("preparation did not own capacity: %v", err)
			}
			if outcome == "cancelled" {
				cancelFirst()
			} else {
				close(release)
			}
			var admitted admission
			select {
			case admitted = <-done:
			case <-ctx.Done():
				t.Fatal("preparation did not settle")
			}
			if outcome == "cancelled" {
				if admitted.handle != nil || !errors.Is(admitted.err, context.Canceled) {
					t.Fatalf("cancelled preparation: %+v", admitted)
				}
			} else {
				if admitted.err != nil || admitted.handle == nil {
					t.Fatalf("admission: %+v", admitted)
				}
				if err := admitted.handle.EndWithOutcome(ctx, sessions.RunOutcome{Status: outcome}); err != nil {
					t.Fatal(err)
				}
			}
			second, err = queue.StartClaim(ctx, workspace, "worker", 1, claims[1], json.RawMessage(`{"model":"test"}`))
			if err != nil || second == nil {
				t.Fatalf("capacity not released after %s: %v", outcome, err)
			}
			if err := second.EndWithOutcome(ctx, sessions.RunOutcome{Status: "completed"}); err != nil {
				t.Fatal(err)
			}
		})
	}
}
