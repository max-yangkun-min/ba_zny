package sessions

import (
	"encoding/json"
	"testing"
)

func TestActiveBusinessRunWithoutMessages(t *testing.T) {
	firstStart, _ := RunStartEntry("r1", json.RawMessage(`{"session_id":"s1"}`))
	firstEnd, _ := RunEndEntry("r1", RunOutcome{Status: "completed"})
	start, _ := RunStartEntry("r2", json.RawMessage(`{"branch_tip":"old"}`))
	emptyStart, _ := RunStartEntry("r2", json.RawMessage(`{"session_id":"s1"}`))
	failed, _ := RunEndEntry("r2", RunOutcome{Status: "failed"})
	interrupted, _ := RunEndEntry("r2", RunOutcome{Status: "interrupted"})
	compactStart, _ := RunStartEntry("compact", json.RawMessage(`{"start_reason":"manual-compaction"}`))
	compactEnd, _ := RunEndEntry("compact", RunOutcome{Status: "completed", CompactionRun: true})
	prior := []Entry{firstStart, {Kind: "message", ID: "old", Message: json.RawMessage(`{"role":"assistant","content":"done"}`)}, firstEnd}
	withPrior := func(entries ...Entry) []Entry { return append(append([]Entry(nil), prior...), entries...) }
	rewind := Entry{Kind: "rewind_marker", TargetID: "old"}
	for _, tc := range []struct {
		name    string
		entries []Entry
		run     string
		status  string
	}{
		{"empty-failure", []Entry{emptyStart, failed}, "r2", "failed"},
		{"failure-after-answer", withPrior(start, failed), "r2", "failed"},
		{"interruption-after-answer", withPrior(start, interrupted), "r2", "interrupted"},
		{"unfinished", withPrior(start), "r2", "running"},
		{"rewind-after-failure", withPrior(start, failed, rewind), "r1", "completed"},
		{"late-end-after-rewind", withPrior(start, rewind, failed), "r1", "completed"},
		{"truncate-after-failure", withPrior(start, failed, Entry{Kind: "truncate", TargetID: "old"}), "r1", "completed"},
		{"failure-after-rewind", withPrior(rewind, start, failed), "r2", "failed"},
		{"manual-compaction", withPrior(compactStart, compactEnd), "r1", "completed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			for i := range tc.entries {
				tc.entries[i].LogSeq = uint64(i + 1)
			}
			control := ActiveBusinessRun(HistoryFromEntries(tc.entries))
			if control == nil {
				t.Fatal("missing active business run")
			}
			var run string
			_ = json.Unmarshal(control.Extra["run_id"], &run)
			if run != tc.run || BusinessRunStatus(*control) != tc.status {
				t.Fatalf("run=%s status=%s want=%s/%s", run, BusinessRunStatus(*control), tc.run, tc.status)
			}
		})
	}
}
