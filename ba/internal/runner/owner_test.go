package runner

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

func TestStartClaimDecisionTable(t *testing.T) {
	tests := []struct {
		name       string
		kind       string
		reclaimed  bool
		started    bool
		stepEnded  bool
		continued  bool
		ended      bool
		wantHandle bool
		wantError  bool
		wantEnds   int
	}{
		{"new start", "start", false, false, false, false, false, true, false, 0},
		{"new start already ended", "start", false, true, false, false, true, false, false, 1},
		{"new start duplicate", "start", false, true, false, false, false, false, false, 0},
		{"new resume", "resume", false, true, true, false, false, true, false, 0},
		{"new resume already ended", "resume", false, true, true, false, true, false, false, 1},
		{"new resume without boundary", "resume", false, true, false, false, false, false, false, 0},
		{"new resume already continued", "resume", false, true, true, true, false, false, false, 0},
		{"reclaimed start before side effects", "start", true, false, false, false, false, true, false, 0},
		{"reclaimed start orphaned", "start", true, true, false, false, false, false, false, 1},
		{"reclaimed start already ended", "start", true, true, false, false, true, false, false, 1},
		{"reclaimed resume", "resume", true, true, true, false, false, false, false, 1},
		{"reclaimed resume already ended", "resume", true, true, true, false, true, false, false, 1},
		{"reclaimed resume already continued", "resume", true, true, true, true, false, false, false, 0},
		{"reclaimed resume without start", "resume", true, false, false, false, false, false, false, 0},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			ctx := context.Background()
			r, done := redisFixture(t)
			defer done()
			workspace, root := historyFixture(t)
			w, err := sessions.OpenWriter(workspace, "s1", nil)
			if err != nil {
				t.Fatal(err)
			}
			var handoff uint64
			if tt.started {
				start, _ := sessions.RunStartEntry("r1", json.RawMessage(`{"model":"test","tools":[],"tool_specs":[],"system_prompt":"exact frozen prompt"}`))
				if _, err = w.Append(ctx, start); err != nil {
					t.Fatal(err)
				}
			}
			if tt.stepEnded {
				if _, err = w.Append(ctx, sessions.Entry{ID: "tip", Kind: "message", Message: json.RawMessage(`{"role":"assistant","content":"step"}`)}); err != nil {
					t.Fatal(err)
				}
				previous, _ := sessions.StepEntry("step_end", sessions.StepBoundary{RunID: "r1", StepIndex: 2, TurnLimit: 5})
				if _, err = w.Append(ctx, previous); err != nil {
					t.Fatal(err)
				}
				step, _ := sessions.StepEntry("step_end", sessions.StepBoundary{RunID: "r1", StepIndex: 3, TurnLimit: 5, TurnID: "turn", BranchTip: "tip"})
				written, err := w.Append(ctx, step)
				if err != nil {
					t.Fatal(err)
				}
				handoff = written.LogSeq
			}
			if tt.continued {
				next, _ := sessions.StepEntry("step_start", sessions.StepBoundary{RunID: "r1", StepIndex: 4, TurnLimit: 5})
				if _, err = w.Append(ctx, next); err != nil {
					t.Fatal(err)
				}
			}
			if tt.ended {
				end, _ := sessions.RunEndEntry("r1", sessions.RunOutcome{Status: "completed"})
				if _, err = w.Append(ctx, end); err != nil {
					t.Fatal(err)
				}
			}
			lostCompaction := tt.reclaimed && tt.kind == "start" && tt.ended
			if lostCompaction {
				_, err = w.Append(ctx, sessions.Entry{Kind: "compaction", Extra: map[string]json.RawMessage{
					"run_id": json.RawMessage(`"r1"`),
					"data":   json.RawMessage(`{"compaction_id":"auto-1","status":"streaming","trigger":"auto"}`),
				}})
				if err != nil {
					t.Fatal(err)
				}
			}
			if err = w.Close(); err != nil {
				t.Fatal(err)
			}
			if _, err = r.SubmitRun(ctx, RunRequest{SessionID: "s1", RunID: "r1", UserID: "u1", Kind: tt.kind, HandoffLogSeq: handoff}); err != nil {
				t.Fatal(err)
			}
			claims, err := r.ClaimNew(ctx, "old", 1)
			if err != nil || len(claims) != 1 {
				t.Fatalf("new claim: %v %+v", err, claims)
			}
			if claims[0].Reclaimed {
				t.Fatal("new claim marked reclaimed")
			}
			if tt.reclaimed {
				claims, err = r.ClaimStale(ctx, "new", 0, 1)
				if err != nil || len(claims) != 1 || !claims[0].Reclaimed {
					t.Fatalf("stale claim: %v %+v", err, claims)
				}
			}
			if tt.kind == "resume" && tt.wantHandle {
				raw, boundary, err := ReadResume(workspace, claims[0])
				var frozen map[string]any
				json.Unmarshal(raw, &frozen)
				if err != nil || boundary == nil || frozen["system_prompt"] != "exact frozen prompt" {
					t.Fatalf("ReadResume lost frozen fields: %s %v", raw, err)
				}
			}
			h, err := r.StartClaim(ctx, workspace, "new", 1, claims[0], json.RawMessage(`{"model":"test","tools":[],"tool_specs":[],"system_prompt":"exact frozen prompt"}`))
			if (err != nil) != tt.wantError || (h != nil) != tt.wantHandle {
				t.Fatalf("handle=%v error=%v", h, err)
			}
			if h != nil {
				var frozen map[string]any
				if err := json.Unmarshal(h.RunSpec, &frozen); err != nil || frozen["system_prompt"] != "exact frozen prompt" || frozen["tools"] == nil {
					t.Fatalf("owner did not resolve its exact frozen fields: %s %v", h.RunSpec, err)
				}
				if owner, e := r.LeaseOwner(ctx, "s1"); e != nil || owner != "new|u1" {
					t.Fatalf("lease owner=%q error=%v", owner, e)
				}
				if tt.kind == "resume" && (h.ResumeFrom == nil || h.ResumeFrom.StepIndex != 3 || h.ResumeFrom.BranchTip != "tip") {
					t.Fatalf("resume boundary: %+v", h.ResumeFrom)
				}
				if tt.kind == "start" && h.ResumeFrom != nil {
					t.Fatalf("start has boundary: %+v", h.ResumeFrom)
				}
				if err = h.Close(ctx); err != nil {
					t.Fatal(err)
				}
			}
			entries, err := sessions.Read(filepath.Join(root, "session.jsonl"))
			if err != nil {
				t.Fatal(err)
			}
			var starts, ends, interruptedCompactions int
			for _, entry := range entries {
				if entry.Kind == "compaction" && strings.Contains(string(entry.Extra["data"]), `"status":"interrupted"`) {
					interruptedCompactions++
				}
				if entry.Kind == "run_start" {
					starts++
				}
				if entry.Kind == "run_end" {
					ends++
					if !tt.ended && !tt.wantHandle {
						var outcome string
						_ = json.Unmarshal(entry.Extra["status"], &outcome)
						if outcome != "interrupted" {
							t.Fatalf("end status: %s", outcome)
						}
					}
				}
			}
			if lostCompaction && interruptedCompactions != 1 {
				t.Fatalf("interrupted compactions=%d, want 1", interruptedCompactions)
			}
			wantStarts := 0
			if tt.started || tt.kind == "start" && tt.wantHandle {
				wantStarts = 1
			}
			if starts != wantStarts || ends != tt.wantEnds {
				t.Fatalf("starts=%d ends=%d, want %d/%d", starts, ends, wantStarts, tt.wantEnds)
			}
			length, err := r.Client.XLen(ctx, defaultPendingRuns).Result()
			var wantPending int64
			if tt.wantError {
				wantPending = 1
			}
			if err != nil || length != wantPending {
				t.Fatalf("pending=%d error=%v", length, err)
			}
		})
	}
}

func TestRunHandleKeepsCommandsAndEndOnClaimedSession(t *testing.T) {
	ctx := context.Background()
	r, done := redisFixture(t)
	defer done()
	workspace, _ := historyFixture(t)
	for _, name := range []string{"workspace", ".blade/history"} {
		if err := os.MkdirAll(filepath.Join(workspace, "s2", name), 0700); err != nil {
			t.Fatal(err)
		}
	}
	var handles []*RunHandle
	for _, req := range []RunRequest{
		{SessionID: "s1", RunID: "r1", UserID: "u", Kind: "start"},
		{SessionID: "s2", RunID: "r2", UserID: "u", Kind: "start"},
	} {
		if _, err := r.SubmitRun(ctx, req); err != nil {
			t.Fatal(err)
		}
		claims, err := r.ClaimNew(ctx, "owner", 1)
		if err != nil || len(claims) != 1 {
			t.Fatalf("claim: %v %v", err, claims)
		}
		h, err := r.StartClaim(ctx, workspace, "owner", 2, claims[0], json.RawMessage(`{"model":"test"}`))
		if err != nil || h == nil {
			t.Fatalf("start: %v %v", err, h)
		}
		handles = append(handles, h)
	}
	if _, err := r.SendCommand(ctx, "s2", Command{ID: "only-s2", Kind: "AppendInput"}); err != nil {
		t.Fatal(err)
	}
	build := func(Command) (sessions.Entry, error) { return sessions.Entry{Kind: "message", ID: "input"}, nil }
	if err := handles[0].ApplyCommands(ctx, build); err != nil {
		t.Fatal(err)
	}
	if err := handles[1].ApplyCommands(ctx, build); err != nil {
		t.Fatal(err)
	}
	for i, h := range handles {
		if err := h.End(ctx, "completed", "done"); err != nil {
			t.Fatal(err)
		}
		sid := []string{"s1", "s2"}[i]
		entries, err := sessions.Read(filepath.Join(workspace, sid, ".blade", "history", "session.jsonl"))
		if err != nil {
			t.Fatal(err)
		}
		var messages int
		for _, entry := range entries {
			if entry.Kind == "message" {
				messages++
			}
			if entry.Kind == "run_end" {
				var got string
				_ = json.Unmarshal(entry.Extra["run_id"], &got)
				if got != []string{"r1", "r2"}[i] {
					t.Fatalf("%s ended %s", sid, got)
				}
			}
		}
		if messages != i {
			t.Fatalf("%s messages=%d", sid, messages)
		}
	}
}

func TestDrainRunCommandsPreservesLateAppendInput(t *testing.T) {
	ctx := context.Background()
	r, done := redisFixture(t)
	defer done()
	workspace, _ := historyFixture(t)
	if _, err := r.SubmitRun(ctx, RunRequest{SessionID: "s1", RunID: "new", UserID: "u", Kind: "start"}); err != nil {
		t.Fatal(err)
	}
	claims, err := r.ClaimNew(ctx, "owner", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claim=%v err=%v", claims, err)
	}
	h, err := r.StartClaim(ctx, workspace, "owner", 1, claims[0], json.RawMessage(`{"model":"test"}`))
	if err != nil {
		t.Fatal(err)
	}
	defer h.Close(ctx)
	oldEnd, _ := sessions.RunEndEntry("old", sessions.RunOutcome{Status: "completed"})
	if _, err := h.Append(ctx, oldEnd); err != nil {
		t.Fatal(err)
	}
	if _, err := r.SendCommand(ctx, "s1", Command{ID: "late", Kind: "AppendInput", Payload: json.RawMessage(`{"run_id":"old","message":"继续"}`)}); err != nil {
		t.Fatal(err)
	}
	entries, stopped, err := h.DrainRunCommands(ctx, "new", "", false)
	if err != nil || stopped || len(entries) != 1 || !strings.Contains(string(entries[0].Message), "继续") {
		t.Fatalf("late supplement lost: entries=%v stopped=%v err=%v", entries, stopped, err)
	}
}

func TestDrainRunCommandsKeepsFutureStopAndDropsEndedStop(t *testing.T) {
	ctx := context.Background()
	r, done := redisFixture(t)
	defer done()
	workspace, _ := historyFixture(t)
	if _, err := r.SubmitRun(ctx, RunRequest{SessionID: "s1", RunID: "current", UserID: "u", Kind: "start"}); err != nil {
		t.Fatal(err)
	}
	claims, err := r.ClaimNew(ctx, "owner", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claim=%v err=%v", claims, err)
	}
	h, err := r.StartClaim(ctx, workspace, "owner", 1, claims[0], json.RawMessage(`{"model":"test"}`))
	if err != nil {
		t.Fatal(err)
	}
	defer h.Close(ctx)
	oldEnd, _ := sessions.RunEndEntry("ended", sessions.RunOutcome{Status: "completed"})
	if _, err := h.Append(ctx, oldEnd); err != nil {
		t.Fatal(err)
	}
	for _, command := range []Command{
		{ID: "future-stop", Kind: "StopRun", Payload: json.RawMessage(`{"run_id":"future"}`)},
		{ID: "ended-stop", Kind: "StopRun", Payload: json.RawMessage(`{"run_id":"ended"}`)},
	} {
		if _, err := r.SendCommand(ctx, "s1", command); err != nil {
			t.Fatal(err)
		}
	}
	if _, stopped, err := h.DrainRunCommands(ctx, "current", "", false); err != nil || stopped {
		t.Fatalf("current run stopped=%v err=%v", stopped, err)
	}
	pending, err := r.readCommands(ctx, "s1")
	if err != nil || len(pending) != 1 || pending[0].Command.ID != "future-stop" {
		t.Fatalf("pending=%v err=%v", pending, err)
	}
	if _, stopped, err := h.DrainRunCommands(ctx, "future", "", false); err != nil || !stopped {
		t.Fatalf("future run stopped=%v err=%v", stopped, err)
	}
}

// A rewind queued during a planned handoff is drained by the new owner. The
// resume must stop instead of continuing from the removed handoff tip.
func TestMissingFrozenRecoveryFieldLeavesClaimPending(t *testing.T) {
	ctx := context.Background()
	r, done := redisFixture(t)
	defer done()
	workspace, root := historyFixture(t)
	w, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	start, _ := sessions.RunStartEntry("r1", json.RawMessage(`{"model":"test","tools":[],"system_prompt":"must survive"}`))
	if _, err := w.Append(ctx, start); err != nil {
		t.Fatal(err)
	}
	step, _ := sessions.StepEntry("step_end", sessions.StepBoundary{RunID: "r1", StepIndex: 1})
	written, _ := w.Append(ctx, step)
	w.Close()
	blobs, _ := os.ReadDir(filepath.Join(root, "run-spec-fields"))
	os.Remove(filepath.Join(root, "run-spec-fields", blobs[0].Name()))
	if _, err := r.SubmitRun(ctx, RunRequest{SessionID: "s1", RunID: "r1", UserID: "u1", Kind: "resume", HandoffLogSeq: written.LogSeq}); err != nil {
		t.Fatal(err)
	}
	claims, err := r.ClaimNew(ctx, "owner", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claims=%v %v", claims, err)
	}
	if _, _, err := ReadResume(workspace, claims[0]); err == nil {
		t.Fatal("ReadResume silently ignored a missing frozen field")
	}
	if handle, err := r.StartClaim(ctx, workspace, "owner", 1, claims[0], nil); err == nil || handle != nil {
		t.Fatalf("recovery admitted missing field: handle=%v err=%v", handle, err)
	}
	pending, err := r.ClaimStale(ctx, "retry", 0, 1)
	if err != nil || len(pending) != 1 {
		t.Fatalf("failed recovery ACK'd its claim: %v %v", pending, err)
	}
}

func TestResumeStopsWhenDrainedRewindRemovesHandoffTip(t *testing.T) {
	ctx := context.Background()
	r, done := redisFixture(t)
	defer done()
	workspace, root := historyFixture(t)
	w, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	start, _ := sessions.RunStartEntry("r1", json.RawMessage(`{"model":"test"}`))
	step, _ := sessions.StepEntry("step_end", sessions.StepBoundary{RunID: "r1", StepIndex: 1, TurnLimit: 5, TurnID: "turn", BranchTip: "tip"})
	var handoff uint64
	for _, entry := range []sessions.Entry{
		{ID: "u1", Kind: "message", Message: json.RawMessage(`{"role":"user","content":"hello"}`)},
		start,
		{ID: "tip", ParentID: "u1", Kind: "message", Message: json.RawMessage(`{"role":"assistant","content":"step"}`)},
		step,
	} {
		written, err := w.Append(ctx, entry)
		if err != nil {
			t.Fatal(err)
		}
		handoff = written.LogSeq
	}
	if err = w.Close(); err != nil {
		t.Fatal(err)
	}
	payload, _ := json.Marshal(HistoryWrite{TargetID: "u1"})
	if _, err = r.SendCommand(ctx, "s1", Command{ID: "rewind-1", Kind: "Truncate", Payload: payload}); err != nil {
		t.Fatal(err)
	}
	if _, err = r.SubmitRun(ctx, RunRequest{SessionID: "s1", RunID: "r1", UserID: "u1", Kind: "resume", HandoffLogSeq: handoff}); err != nil {
		t.Fatal(err)
	}
	claims, err := r.ClaimNew(ctx, "new", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claims=%v err=%v", claims, err)
	}
	h, err := r.StartClaim(ctx, workspace, "new", 1, claims[0], nil)
	if err != nil || h != nil {
		t.Fatalf("handle=%v err=%v", h, err)
	}
	entries, err := sessions.Read(filepath.Join(root, "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	last := entries[len(entries)-1]
	if last.Kind != "run_end" || string(last.Extra["finish_reason"]) != `"user_stop"` {
		t.Fatalf("last=%+v", last)
	}
}

func TestAppendEndCarriesConsoleFactWithoutExtraHistoryWrite(t *testing.T) {
	for _, tc := range []struct {
		name, status, reason, scope, want string
		headless, compact                 bool
	}{
		{name: "user", status: "completed", reason: "user", scope: "chat", want: "completed"},
		{name: "waiting", status: "waiting_for_input", reason: "user", scope: "chat", want: "paused"},
		{name: "headless", status: "completed", reason: "user", scope: "internal", want: "completed", headless: true},
		{name: "compaction", status: "completed", reason: "manual-compaction", scope: "internal", want: "completed", compact: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			queue, done := redisFixture(t)
			defer done()
			root, _ := historyFixture(t)
			sid := "s1"
			ctx := context.Background()
			spec, _ := json.Marshal(map[string]any{"start_reason": tc.reason, "headless": tc.headless})
			if _, err := queue.SubmitRun(ctx, RunRequest{SessionID: sid, RunID: "console-run", UserID: "u1", Kind: "start"}); err != nil {
				t.Fatal(err)
			}
			claims, err := queue.ClaimNew(ctx, "console-owner", 1)
			if err != nil || len(claims) != 1 {
				t.Fatalf("claim: %v %+v", err, claims)
			}
			h, err := queue.StartClaim(ctx, root, "console-owner", 1, claims[0], spec)
			if err != nil || h == nil {
				t.Fatalf("start: %v", err)
			}
			defer h.Close(ctx)
			if err = h.AppendEnd(context.Background(), sessions.RunOutcome{Status: tc.status, CompactionRun: tc.compact}); err != nil {
				t.Fatal(err)
			}
			entries, err := h.Entries()
			if err != nil {
				t.Fatal(err)
			}
			last := entries[len(entries)-1]
			if last.Kind != "run_end" {
				t.Fatal("observation added another durable write")
			}
			var fact struct{ Run, Scope, Status, Reason string }
			var raw map[string]string
			if err = json.Unmarshal(last.Extra["data"], &raw); err != nil {
				t.Fatal(err)
			}
			if raw["node_id"] != "" || raw["timestamp"] != last.Timestamp {
				t.Fatalf("runner-local hostname or missing timestamp: %+v", raw)
			}
			fact.Run, fact.Scope, fact.Status, fact.Reason = raw["run_id"], raw["scope"], raw["status"], raw["start_reason"]
			if fact.Run != "console-run" || fact.Scope != tc.scope || fact.Status != tc.want || fact.Reason != tc.reason {
				t.Fatalf("wrong console fact %+v", fact)
			}
		})
	}
}
