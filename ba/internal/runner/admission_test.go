package runner

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

func TestAdmissionCASRejectsCompetingRunsAndPlayback(t *testing.T) {
	for _, operation := range []string{"ordinary", "manual", "replay", "checkpoint"} {
		t.Run(operation, func(t *testing.T) {
			queue, done := redisFixture(t)
			defer done()
			workspace, _ := historyFixture(t)
			ctx := context.Background()
			if err := queue.Init(ctx); err != nil {
				t.Fatal(err)
			}
			expected := uint64(0)
			if _, err := queue.SubmitRun(ctx, RunRequest{SessionID: "s1", UserID: "alice", RunID: "second", Kind: "start", ExpectedAdmissionLogSeq: &expected}); err != nil {
				t.Fatal(err)
			}
			claims, err := queue.ClaimNew(ctx, "runner", 1)
			if err != nil || len(claims) != 1 {
				t.Fatal(err)
			}
			var release func() error
			if operation == "ordinary" || operation == "manual" {
				if _, err = queue.SubmitRun(ctx, RunRequest{SessionID: "s1", UserID: "alice", RunID: "first", Kind: "start", ExpectedAdmissionLogSeq: &expected}); err != nil {
					t.Fatal(err)
				}
				first, err := queue.ClaimNew(ctx, "runner", 1)
				if err != nil || len(first) != 1 {
					t.Fatal(err)
				}
				spec := json.RawMessage(`{"message":"first"}`)
				if operation == "manual" {
					spec = json.RawMessage(`{"start_reason":"manual-compaction"}`)
				}
				handle, err := queue.StartClaim(ctx, workspace, "runner", 2, first[0], spec)
				if err != nil || handle == nil {
					t.Fatalf("first claim: %v", err)
				}
				release = func() error {
					return handle.EndWithOutcome(ctx, sessions.RunOutcome{Status: "completed", CompactionRun: operation == "manual"})
				}
			} else {
				writer, err := sessions.OpenWriter(workspace, "s1", nil)
				if err != nil {
					t.Fatal(err)
				}
				kind := "message"
				if operation == "checkpoint" {
					kind = "rewind_marker"
				}
				if _, err = writer.Append(ctx, sessions.Entry{Kind: kind, ID: "maintenance-boundary", Message: json.RawMessage(`{"role":"user","content":"replay input"}`)}); err != nil {
					t.Fatal(err)
				}
				release = writer.Close
			}
			prepared := 0
			prepare := func(context.Context, []sessions.Entry, *sessions.Writer) error { prepared++; return nil }
			if _, err = queue.StartClaim(ctx, workspace, "runner", 2, claims[0], json.RawMessage(`{"message":"second"}`), prepare); !errors.Is(err, sessions.ErrHistoryBusy) {
				t.Fatalf("concurrent claim missed lock: %v", err)
			}
			if err = release(); err != nil {
				t.Fatal(err)
			}
			for range 2 {
				handle, err := queue.StartClaim(ctx, workspace, "runner", 2, claims[0], json.RawMessage(`{"message":"second"}`), prepare)
				if err != nil || handle != nil {
					t.Fatalf("stale or repeated admission executed: handle=%v error=%v", handle, err)
				}
			}
			history, err := sessions.ReadRootMetadataAt(workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			rejected := 0
			for _, entry := range history.Entries {
				var id string
				_ = json.Unmarshal(entry.Extra["run_id"], &id)
				if id != "second" {
					continue
				}
				if entry.Kind != "run_rejected" {
					t.Fatalf("rejected admission invented run facts: %+v", entry)
				}
				rejected++
			}
			if rejected != 1 || prepared != 0 {
				t.Fatalf("rejected=%d preparation side effects=%d", rejected, prepared)
			}
		})
	}
}

func TestAdmissionIgnoresDetachedFollowupAndAllowsUnconditionalRecovery(t *testing.T) {
	for _, conditional := range []bool{true, false} {
		queue, done := redisFixture(t)
		workspace, _ := historyFixture(t)
		ctx := context.Background()
		queue.Init(ctx)
		expected := uint64(0)
		var version *uint64
		if conditional {
			version = &expected
		}
		queue.SubmitRun(ctx, RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start", ExpectedAdmissionLogSeq: version})
		claims, err := queue.ClaimNew(ctx, "runner", 1)
		if err != nil || len(claims) != 1 {
			t.Fatal(err)
		}
		writer, err := sessions.OpenWriter(workspace, "s1", nil)
		if err != nil {
			t.Fatal(err)
		}
		kind := "post_chat_followup"
		if !conditional {
			kind = "message"
		}
		if _, err = writer.Append(ctx, sessions.Entry{Kind: kind, ID: "later", Message: json.RawMessage(`{"role":"assistant","content":"later"}`)}); err != nil {
			t.Fatal(err)
		}
		writer.Close()
		handle, err := queue.StartClaim(ctx, workspace, "runner", 2, claims[0], json.RawMessage(`{"message":"resume"}`))
		if err != nil || handle == nil {
			t.Fatalf("conditional=%v did not admit: %v", conditional, err)
		}
		handle.End(ctx, "completed", "completed")
		done()
	}
}
