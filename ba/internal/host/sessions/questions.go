package sessions

import (
	"encoding/json"
	"slices"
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
	active := history.ActiveBranchEntries()
	activeIDs := make(map[string]bool, len(active))
	for _, entry := range active {
		if entry.ID != "" {
			activeIDs[entry.ID] = true
		}
	}
	starts := make(map[string]uint64)
	compactionStarts := make(map[string]bool)
	for _, entry := range history.Entries {
		if entry.Kind != "run_start" {
			continue
		}
		var runID string
		var spec struct {
			BranchTip string `json:"branch_tip"`
		}
		_ = json.Unmarshal(entry.Extra["run_id"], &runID)
		compaction := IsCompactionRunControl(entry)
		if compaction {
			spec.BranchTip = entry.ParentID
		} else {
			_ = json.Unmarshal(entry.Extra["run_spec"], &spec)
		}
		if runID != "" && (spec.BranchTip == "" || activeIDs[spec.BranchTip]) {
			starts[runID] = entry.LogSeq
			if compaction {
				compactionStarts[runID] = true
				active = append(active, entry)
			}
		}
	}
	for _, entry := range history.Entries {
		if IsCompactionAnnotation(entry) && (entry.ParentID == "" || activeIDs[entry.ParentID]) {
			active = append(active, entry)
		}
		if entry.Kind != "run_end" {
			continue
		}
		var runID string
		_ = json.Unmarshal(entry.Extra["run_id"], &runID)
		start, ok := starts[runID]
		if !ok {
			continue
		}
		if compactionStarts[runID] {
			active = append(active, entry)
			continue
		}
		for _, branchEntry := range active {
			if branchEntry.Kind == "message" && branchEntry.LogSeq > start && branchEntry.LogSeq < entry.LogSeq {
				active = append(active, entry)
				break
			}
		}
	}
	sort.SliceStable(active, func(i, j int) bool { return active[i].LogSeq < active[j].LogSeq })
	return active
}

func IsCompactionRunControl(entry Entry) bool {
	return (entry.Kind == "run_start" || entry.Kind == "run_end") &&
		(string(entry.Extra["compaction_run"]) == "true" || string(entry.Extra["economical_compaction"]) == "true")
}

func IsCompactionAnnotation(entry Entry) bool {
	return entry.Kind == "compaction" && entry.ID == ""
}

// PendingQuestions uses one branch and run-end decision for both server answer
// validation and runner child continuation. A child_pause without a frozen Go
// loop_started record is a pre-switch question whose state cannot be resumed.
func PendingQuestions(history History) []PendingQuestion {
	entries := AnswerBranchEntries(history)
	return pendingQuestions(history, entries, LatestBusinessRun(entries))
}

// ActiveQuestions is the answerable subset for display and input admission.
// The runner also uses PendingQuestions on a frozen branch to resume children.
func ActiveQuestions(history History) []PendingQuestion {
	entries := AnswerBranchEntries(history)
	waiting := activeBusinessRun(history, entries)
	if waiting == nil || BusinessRunStatus(*waiting) != "waiting_for_input" {
		return nil
	}
	return slices.DeleteFunc(pendingQuestions(history, entries, waiting), func(q PendingQuestion) bool {
		return q.Legacy || q.Answered
	})
}

func pendingQuestions(history History, entries []Entry, waiting *Entry) []PendingQuestion {
	boundary := ImportBoundaryLogSeq(history)
	if waiting == nil || waiting.LogSeq <= boundary || BusinessRunStatus(*waiting) != "waiting_for_input" {
		return nil
	}
	activeIDs := make(map[string]bool, len(entries))
	activeCalls := make(map[string]bool)
	answers := make(map[string]uint64)
	for _, entry := range entries {
		if entry.LogSeq <= boundary {
			continue
		}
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
		if entry.LogSeq <= boundary || entry.Kind != "message" || entry.LoopName != "root" {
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
		if entry.Kind != "run_start" || entry.LogSeq <= boundary {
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
