package sessions

import "encoding/json"

// ActiveBusinessRun includes controls before the run's first message. Ended
// runs before a branch selection must contribute to the selected answer branch;
// runs started after that selection also count when they produce no messages.
func ActiveBusinessRun(history History) *Entry {
	latest := LatestBusinessRun(AnswerBranchEntries(history))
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
		if e.Kind == "run_end" {
			var rid string
			_ = json.Unmarshal(e.Extra["run_id"], &rid)
			ended[rid] = e
		}
	}
	for i := len(history.Entries) - 1; i >= 0; i-- {
		e := history.Entries[i]
		if e.Kind != "run_start" || BusinessRunStatus(e) == "" {
			continue
		}
		var rid string
		var spec struct {
			BranchTip string `json:"branch_tip"`
		}
		_ = json.Unmarshal(e.Extra["run_id"], &rid)
		_ = json.Unmarshal(e.Extra["run_spec"], &spec)
		if rid == "" || (spec.BranchTip != "" && !ids[spec.BranchTip]) {
			continue
		}
		if end, ok := ended[rid]; ok {
			if e.LogSeq <= selection || BusinessRunStatus(end) == "" {
				continue
			}
			e = end
		}
		if latest == nil || e.LogSeq > latest.LogSeq {
			return &e
		}
	}
	return latest
}
