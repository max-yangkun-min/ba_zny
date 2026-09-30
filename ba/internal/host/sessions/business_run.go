package sessions

import "encoding/json"

// ActiveBusinessRun includes an unfinished start even before its first message.
// AnswerBranchEntries supplies ended runs belonging to the selected branch.
func ActiveBusinessRun(history History) *Entry {
	latest := LatestBusinessRun(AnswerBranchEntries(history))
	ended := map[string]bool{}
	ids := map[string]bool{}
	for _, e := range history.ActiveBranchEntries() {
		if e.ID != "" {
			ids[e.ID] = true
		}
	}
	for _, e := range history.Entries {
		if e.Kind == "run_end" {
			var rid string
			_ = json.Unmarshal(e.Extra["run_id"], &rid)
			ended[rid] = true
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
		if rid != "" && !ended[rid] && (spec.BranchTip == "" || ids[spec.BranchTip]) && (latest == nil || e.LogSeq > latest.LogSeq) {
			return &e
		}
	}
	return latest
}
