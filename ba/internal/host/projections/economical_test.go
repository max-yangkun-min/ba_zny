package projections

import "testing"

func TestEconomicalMaintenanceHistoryKeepsOneIdentity(t *testing.T) {
	start := map[string]any{"kind": "run_start", "run_id": "economic-run", "economical_compaction": true, "timestamp": "2026-11-12T10:00:00Z"}
	for _, terminal := range []string{"running", "summary", "failed", "interrupted", "skipped"} {
		t.Run(terminal, func(t *testing.T) {
			entries := []map[string]any{start}
			if terminal == "summary" {
				entries = append(entries, map[string]any{"kind": "compaction", "id": "compact-economic-run", "message": map[string]any{"role": "assistant", "content": "durable summary"}, "data": map[string]any{"compaction_id": "economic-run", "trigger": "auto", "summary_range": map[string]any{"start_entry_id": "old", "end_entry_id": "old-result"}}})
			}
			if terminal != "running" {
				status := terminal
				if terminal == "summary" || terminal == "skipped" {
					status = "completed"
				}
				entries = append(entries, map[string]any{"kind": "run_end", "run_id": "economic-run", "economical_compaction": true, "status": status, "compaction_run": true, "finish_reason": terminal})
			}
			turns, err := NewBuilder(BuilderOptions{}).ProjectHistory(HistoryInput{Entries: entries})
			if err != nil || len(turns) != 1 {
				t.Fatalf("turns=%+v err=%v", turns, err)
			}
			want := StatusStreaming
			if terminal == "summary" || terminal == "skipped" {
				want = StatusCompleted
			} else if terminal == "failed" {
				want = StatusFailed
			} else if terminal == "interrupted" {
				want = StatusInterrupted
			}
			if turns[0].Status != want || turns[0].TurnID != "compaction:economic-run" {
				t.Fatalf("turn=%+v want=%s", turns[0], want)
			}
			if terminal == "summary" && (turns[0].SummaryFull == nil || *turns[0].SummaryFull != "durable summary") {
				t.Fatalf("maintenance fallback replaced real summary: %+v", turns[0])
			}
		})
	}
}
