package sessions

import (
	"encoding/json"
	"sort"
)

// PendingQuestion is an unanswered tool call on the selected conversation
// branch. Child questions retain their own loop identity for durable answers.
type PendingQuestion struct {
	ToolCallID string
	LoopName   string
	Pause      map[string]any
	Legacy     bool
	Answered   bool
	Sequence   uint64
}

// AnswerBranchEntries attaches relevant idless run controls to the selected
// branch. A rewind must not make an abandoned answer or continuation active.
func AnswerBranchEntries(history History) []Entry {
	return answerBranchEntries(history, false)
}

// The active-run resolver only needs the latest eligible business end. Keep
// the same branch selection here, but decode a start's frozen spec only when
// its end can contribute; older specs cannot change a later selected control.
func answerBranchEntries(history History, latestOnly bool) []Entry {
	active := history.ActiveBranchEntries()
	activeIDs := make(map[string]bool, len(active))
	for _, entry := range active {
		if entry.ID != "" {
			activeIDs[entry.ID] = true
		}
	}
	starts := make(map[string][]int)
	economicalStarts := make(map[string]bool)
	var ends []Entry
	for i, entry := range history.Entries {
		switch entry.Kind {
		case "run_start":
			var runID string
			_ = json.Unmarshal(entry.Extra["run_id"], &runID)
			if runID != "" {
				starts[runID] = append(starts[runID], i)
				var economical bool
				_ = json.Unmarshal(entry.Extra["economical_compaction"], &economical)
				if economical && (entry.ParentID == "" || activeIDs[entry.ParentID]) {
					economicalStarts[runID] = true
					active = append(active, entry)
				}
			}
		case "run_end":
			if !latestOnly || BusinessRunStatus(entry) != "" {
				ends = append(ends, entry)
			}
		}
	}
	if latestOnly {
		// Sorting the original implementation's result was stable: among equal
		// sequences the last journal end wins. Preserve that tie break as well.
		for i, j := 0, len(ends)-1; i < j; i, j = i+1, j-1 {
			ends[i], ends[j] = ends[j], ends[i]
		}
		sort.SliceStable(ends, func(i, j int) bool { return ends[i].LogSeq > ends[j].LogSeq })
	}
	type startSelection struct {
		sequence uint64
		found    bool
	}
	selected := make(map[string]startSelection)
	for _, entry := range ends {
		var runID string
		_ = json.Unmarshal(entry.Extra["run_id"], &runID)
		start, resolved := selected[runID]
		if !resolved {
			indices := starts[runID]
			for j := len(indices) - 1; j >= 0; j-- {
				candidate := history.Entries[indices[j]]
				var spec struct {
					BranchTip string `json:"branch_tip"`
				}
				var economical bool
				_ = json.Unmarshal(candidate.Extra["economical_compaction"], &economical)
				if economical {
					spec.BranchTip = candidate.ParentID
				} else {
					_ = json.Unmarshal(candidate.Extra["run_spec"], &spec)
				}
				if spec.BranchTip == "" || activeIDs[spec.BranchTip] {
					start = startSelection{candidate.LogSeq, true}
					break
				}
			}
			selected[runID] = start
		}
		if !start.found {
			continue
		}
		included := economicalStarts[runID]
		if included {
			active = append(active, entry)
		} else {
			for _, branchEntry := range active {
				if branchEntry.Kind == "message" && branchEntry.LogSeq > start.sequence && branchEntry.LogSeq < entry.LogSeq {
					active = append(active, entry)
					included = true
					break
				}
			}
		}
		if latestOnly && included {
			break
		}
	}
	sort.SliceStable(active, func(i, j int) bool { return active[i].LogSeq < active[j].LogSeq })
	return active
}

// PendingQuestions uses one branch and run-end decision for both server answer
// validation and runner child continuation. A child_pause without a frozen Go
// loop_started record is a pre-switch question whose state cannot be resumed.
func PendingQuestions(history History) []PendingQuestion {
	entries := AnswerBranchEntries(history)
	waiting := LatestBusinessRun(entries)
	if waiting == nil || BusinessRunStatus(*waiting) != "waiting_for_input" {
		return nil
	}
	activeIDs := make(map[string]bool, len(entries))
	activeCalls := make(map[string]bool)
	answers := make(map[string]uint64)
	for _, entry := range entries {
		if entry.ID != "" {
			activeIDs[entry.ID] = true
		}
		if entry.Kind == "message" {
			var message struct {
				Role      string `json:"role"`
				ToolCalls []struct {
					ID string `json:"id"`
				} `json:"tool_calls"`
			}
			if json.Unmarshal(entry.Message, &message) == nil && message.Role == "assistant" {
				for _, call := range message.ToolCalls {
					activeCalls[call.ID] = true
				}
			}
		}
		if entry.Kind == "ask_user_answer" {
			var data struct {
				ToolCallID string `json:"tool_call_id"`
			}
			if json.Unmarshal(entry.Extra["data"], &data) == nil {
				answers[data.ToolCallID] = entry.LogSeq
			}
		}
	}
	var rootPause map[string]any
	_ = json.Unmarshal(waiting.Extra["pause_tool_data"], &rootPause)
	questions := make([]PendingQuestion, 0)
	if id, _ := rootPause["tool_call_id"].(string); id != "" && activeCalls[id] {
		if source, _ := rootPause["source_loop"].(map[string]any); source == nil {
			questions = append(questions, PendingQuestion{ToolCallID: id, LoopName: "root", Pause: rootPause,
				Answered: answers[id] > waiting.LogSeq, Sequence: waiting.LogSeq})
		}
	}
	finishedCalls := make(map[string]uint64)
	for _, entry := range entries {
		if entry.Kind != "message" || entry.LoopName != "root" {
			continue
		}
		var message struct {
			Role       string `json:"role"`
			ToolCallID string `json:"tool_call_id"`
		}
		if json.Unmarshal(entry.Message, &message) == nil && message.Role == "tool" && message.ToolCallID != "" {
			finishedCalls[message.ToolCallID] = entry.LogSeq
		}
	}
	activeRuns := make(map[string]bool)
	for _, entry := range history.Entries {
		if entry.Kind != "run_start" {
			continue
		}
		var runID string
		var spec struct {
			BranchTip string `json:"branch_tip"`
		}
		_ = json.Unmarshal(entry.Extra["run_id"], &runID)
		_ = json.Unmarshal(entry.Extra["run_spec"], &spec)
		if runID != "" && (spec.BranchTip == "" || activeIDs[spec.BranchTip]) {
			activeRuns[runID] = true
		}
	}
	started := make(map[string]string)
	ended := make(map[string]uint64)
	for _, entry := range history.Entries {
		switch entry.Kind {
		case "loop_started":
			var spec struct {
				ParentCallID string `json:"parent_tool_call_id"`
			}
			if json.Unmarshal(entry.Extra["loop_spec"], &spec) == nil {
				started[entry.LoopName] = spec.ParentCallID
			}
		case "loop_ended":
			var runID, parentCall string
			_ = json.Unmarshal(entry.Extra["run_id"], &runID)
			_ = json.Unmarshal(entry.Extra["parent_fork_tool_call_id"], &parentCall)
			if activeRuns[runID] || finishedCalls[parentCall] > entry.LogSeq {
				ended[entry.LoopName] = entry.LogSeq
			}
		}
	}
	latest := make(map[string]PendingQuestion)
	for _, entry := range history.Entries {
		if entry.Kind != "child_pause" || entry.LogSeq > waiting.LogSeq {
			continue
		}
		var anchor string
		_ = json.Unmarshal(entry.Extra["parent_tip"], &anchor)
		if anchor != "" && !activeIDs[anchor] {
			continue
		}
		var data struct {
			ChildLoopName   string         `json:"child_loop_name"`
			ChildToolCallID string         `json:"child_pause_tool_call_id"`
			ParentCallID    string         `json:"parent_fork_tool_call_id"`
			Pause           map[string]any `json:"pause_tool_data"`
		}
		if json.Unmarshal(entry.Extra["data"], &data) != nil || data.ChildToolCallID == "" || data.ChildLoopName == "" {
			continue
		}
		if ended[data.ChildLoopName] > entry.LogSeq {
			continue
		}
		question := PendingQuestion{ToolCallID: data.ChildToolCallID, LoopName: data.ChildLoopName,
			Pause: data.Pause, Legacy: started[data.ChildLoopName] == "" || started[data.ChildLoopName] != data.ParentCallID,
			Answered: answers[data.ChildToolCallID] > entry.LogSeq, Sequence: entry.LogSeq}
		if old, ok := latest[data.ChildLoopName]; !ok || old.Sequence < question.Sequence {
			latest[data.ChildLoopName] = question
		}
	}
	for _, question := range latest {
		questions = append(questions, question)
	}
	if id, _ := rootPause["tool_call_id"].(string); id != "" {
		if source, _ := rootPause["source_loop"].(map[string]any); source != nil {
			found := false
			for _, question := range questions {
				if question.ToolCallID == id {
					found = true
					break
				}
			}
			loopName, _ := source["name"].(string)
			if !found && started[loopName] == "" {
				questions = append(questions, PendingQuestion{ToolCallID: id, LoopName: loopName,
					Pause: rootPause, Legacy: true, Sequence: waiting.LogSeq})
			}
		}
	}
	sort.SliceStable(questions, func(i, j int) bool { return questions[i].Sequence < questions[j].Sequence })
	return questions
}
