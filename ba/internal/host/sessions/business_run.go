package sessions

import "encoding/json"

// ActiveBusinessRun includes controls before the run's first message. Ended
// runs before a branch selection must contribute to the selected answer branch;
// runs started after that selection also count when they produce no messages.
func ActiveBusinessRun(history History) *Entry {
	return activeBusinessRun(history, AnswerBranchEntries(history))
}

func activeBusinessRun(history History, entries []Entry) *Entry {
	boundary := ImportBoundaryLogSeq(history)
	latest := LatestBusinessRun(entries)
	if latest != nil && latest.LogSeq <= boundary {
		latest = nil
	}
	ended := map[string]Entry{}
	var selection uint64
	ids := map[string]bool{}
	for _, e := range history.ActiveBranchEntries() {
		if e.ID != "" {
			ids[e.ID] = true
		}
	}
	for _, e := range history.Entries {
		if e.Kind == "rewind_marker" || e.Kind == "truncate" {
			selection = e.LogSeq
		}
		if e.Kind == "run_end" && e.LogSeq > boundary {
			var rid string
			_ = json.Unmarshal(e.Extra["run_id"], &rid)
			ended[rid] = e
		}
	}
	for i := len(history.Entries) - 1; i >= 0; i-- {
		e := history.Entries[i]
		if e.LogSeq <= boundary {
			break
		}
		if e.Kind != "run_start" {
			continue
		}
		var rid string
		_ = json.Unmarshal(e.Extra["run_id"], &rid)
		if rid == "" {
			continue
		}
		candidate := e
		if end, ok := ended[rid]; ok {
			if e.LogSeq <= selection || BusinessRunStatus(end) == "" {
				continue
			}
			candidate = end
		}
		if latest != nil && candidate.LogSeq <= latest.LogSeq {
			continue
		}
		if BusinessRunStatus(e) == "" {
			continue
		}
		var spec struct {
			BranchTip string `json:"branch_tip"`
		}
		_ = json.Unmarshal(e.Extra["run_spec"], &spec)
		if spec.BranchTip == "" || ids[spec.BranchTip] {
			return &candidate
		}
	}
	return latest
}
