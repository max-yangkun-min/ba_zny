package consumer

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

// endedRunWithStatus appends a run_start and a run_end carrying status.
func endedRunWithStatus(t *testing.T, c Consumer, runID, status string) {
	t.Helper()
	w, err := sessions.OpenWriter(c.Workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	start, _ := sessions.RunStartEntry(runID, json.RawMessage(`{"mode":"executing"}`))
	if _, err = w.Append(context.Background(), start); err != nil {
		t.Fatal(err)
	}
	if _, err = w.Append(context.Background(), sessions.Entry{Kind: "message", ID: runID + "-assistant",
		Message: json.RawMessage(`{"role":"assistant","content":"done"}`)}); err != nil {
		t.Fatal(err)
	}
	end, err := sessions.RunEndEntry(runID, sessions.RunOutcome{Status: status})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = w.Append(context.Background(), end); err != nil {
		t.Fatal(err)
	}
	if err = w.Close(); err != nil {
		t.Fatal(err)
	}
}

// Consuming a run_end records the terminal fact even when no business owner is
// waiting. The row is what lets any process learn a run ended without watching
// the history file.
func TestConsumeRecordsTerminalFact(t *testing.T) {
	c, _ := fixture(t)
	endedRunWithStatus(t, c, "r1", "completed")
	if err := c.Consume(context.Background(), "s1"); err != nil {
		t.Fatal(err)
	}
	terminal, err := ReadRunTerminal(context.Background(), c.DB, false, "s1", "r1")
	if err != nil {
		t.Fatal(err)
	}
	if terminal == nil {
		t.Fatal("no terminal recorded")
	}
	if terminal.Status != "completed" {
		t.Fatalf("status=%q", terminal.Status)
	}
	if terminal.LogSeq == 0 {
		t.Fatalf("log_seq not recorded: %+v", terminal)
	}
	if terminal.TerminatedAt == "" {
		t.Fatalf("terminated_at not recorded: %+v", terminal)
	}
}

// A run that has not ended has no row, and asking for it is not an error: that
// is the normal state while a run is still going.
func TestReadTerminalMissingIsNotAnError(t *testing.T) {
	c, _ := fixture(t)
	terminal, err := ReadRunTerminal(context.Background(), c.DB, false, "s1", "never-ran")
	if err != nil {
		t.Fatal(err)
	}
	if terminal != nil {
		t.Fatalf("unexpected terminal %+v", terminal)
	}
}

// Re-consuming the same history (restart, duplicate delivery) must not create a
// second row or overwrite the first: the terminal is a fact, not a state.
func TestTerminalWriteIsIdempotent(t *testing.T) {
	c, _ := fixture(t)
	endedRunWithStatus(t, c, "r1", "completed")
	for i := 0; i < 3; i++ {
		if err := c.Consume(context.Background(), "s1"); err != nil {
			t.Fatal(err)
		}
	}
	var count int
	if err := c.DB.QueryRow(`SELECT COUNT(*) FROM session_run_terminals`).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("rows=%d want 1", count)
	}
}

// Every status the runner can end a run with is stored verbatim; the settle
// side distinguishes failed from interrupted, so collapsing them would lose
// information the board needs.
func TestTerminalStatusesRoundTrip(t *testing.T) {
	for _, status := range []string{"completed", "failed", "interrupted", "waiting_for_input"} {
		t.Run(status, func(t *testing.T) {
			c, _ := fixture(t)
			endedRunWithStatus(t, c, "r-"+status, status)
			if err := c.Consume(context.Background(), "s1"); err != nil {
				t.Fatal(err)
			}
			terminal, err := ReadRunTerminal(context.Background(), c.DB, false, "s1", "r-"+status)
			if err != nil {
				t.Fatal(err)
			}
			if terminal == nil || terminal.Status != status {
				t.Fatalf("terminal=%+v want status %q", terminal, status)
			}
		})
	}
}

// A terminal that is already recorded is not rewritten when the same run_end is
// consumed again with a different status — the first durable conclusion wins.
func TestTerminalKeepsFirstConclusion(t *testing.T) {
	c, _ := fixture(t)
	endedRunWithStatus(t, c, "r1", "completed")
	if err := c.Consume(context.Background(), "s1"); err != nil {
		t.Fatal(err)
	}
	end, _ := sessions.RunEndEntry("r1", sessions.RunOutcome{Status: "failed"})
	tx, err := c.DB.Begin()
	if err != nil {
		t.Fatal(err)
	}
	if err := recordRunTerminal(context.Background(), tx, func(int) string { return "?" }, "s1", end); err != nil {
		t.Fatalf("conflicting insert: %v", err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	terminal, err := ReadRunTerminal(context.Background(), c.DB, false, "s1", "r1")
	if err != nil {
		t.Fatal(err)
	}
	if terminal == nil || terminal.Status != "completed" {
		t.Fatalf("terminal=%+v", terminal)
	}
}

// EndedRuns only returns runs somebody is still waiting on, and only for the
// requested owner. A settled run, or one with no waiter at all, is not a
// settlement backlog item.
func TestEndedRunsSelectsOutstandingOwners(t *testing.T) {
	c, _ := fixture(t)
	ctx := context.Background()
	for _, runID := range []string{"board-run", "scheduler-run", "unowned-run", "settled-run"} {
		endedRunWithStatus(t, c, runID, "completed")
	}
	if err := c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	for _, row := range []struct{ runID, owner, state string }{
		{"board-run", "board:7", "waiting"},
		{"scheduler-run", "scheduler:9", "waiting"},
		{"settled-run", "board:8", "settled"},
	} {
		if _, err := c.DB.Exec(
			`INSERT INTO session_run_waiters(session_id,run_id,owner,state) VALUES(?,?,?,?)`,
			"s1", row.runID, row.owner, row.state); err != nil {
			t.Fatal(err)
		}
	}
	board, err := EndedRuns(ctx, c.DB, false, "board:")
	if err != nil {
		t.Fatal(err)
	}
	if len(board) != 1 || board[0].RunID != "board-run" {
		t.Fatalf("board ended runs=%+v", board)
	}
	all, err := EndedRuns(ctx, c.DB, false, "")
	if err != nil {
		t.Fatal(err)
	}
	if len(all) != 2 {
		t.Fatalf("all ended runs=%+v", all)
	}
}
