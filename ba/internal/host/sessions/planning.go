package sessions

import "encoding/json"

// IsPlanningEnter and IsPlanningExit mirror Python's is_planning_enter /
// is_planning_exit, including legacy mode_change records.
func IsPlanningEnter(entry Entry) bool {
	if entry.Kind == "planning_enter" {
		return true
	}
	return entry.Kind == "mode_change" && modeChange(entry, "to") == "planning"
}

func IsPlanningExit(entry Entry) bool {
	if entry.Kind == "planning_exit" {
		return true
	}
	return entry.Kind == "mode_change" && modeChange(entry, "from") == "planning"
}

func modeChange(entry Entry, field string) string {
	var data map[string]any
	_ = json.Unmarshal(entry.Extra["data"], &data)
	value, _ := data[field].(string)
	return value
}

func BranchMode(entries []Entry) string {
	for i := len(entries) - 1; i >= 0; i-- {
		entry := entries[i]
		if entry.LoopName != "" && entry.LoopName != "root" {
			continue
		}
		switch entry.Kind {
		case "planning_enter":
			return "planning"
		case "planning_exit":
			return "executing"
		case "mode_change":
			if mode := modeChange(entry, "to"); mode != "" {
				return mode
			}
		}
	}
	return "executing"
}

func ModeChangeEntry(from, to string) Entry {
	data, _ := json.Marshal(map[string]string{"from": from, "to": to})
	return Entry{Kind: "mode_change", LoopName: "root", Extra: map[string]json.RawMessage{"data": data}}
}

// LegacyPlanningPause reports the old root plan confirmation. Questions and
// child pauses continue to use their existing answer paths.
func LegacyPlanningPause(history History) bool {
	entry := ActiveBusinessRun(history)
	if entry == nil || BusinessRunStatus(*entry) != "waiting_for_input" {
		return false
	}
	var pause struct {
		Name   string
		Source json.RawMessage `json:"source_loop"`
	}
	_ = json.Unmarshal(entry.Extra["pause_tool_data"], &pause)
	return (pause.Name == "builtin:ExitPlanMode" || pause.Name == "ExitPlanMode") && (len(pause.Source) == 0 || string(pause.Source) == "null")
}

// HistoryModeChange resolves a persisted display mode transition.
func HistoryModeChange(entry Entry) string {
	switch entry.Kind {
	case "planning_enter":
		return "planning"
	case "planning_exit":
		return "executing"
	case "mode_change":
		var data map[string]json.RawMessage
		_ = json.Unmarshal(entry.Extra["data"], &data)
		var to, from string
		_ = json.Unmarshal(data["to"], &to)
		_ = json.Unmarshal(data["from"], &from)
		if to == "planning" {
			return "planning"
		}
		if from == "planning" || to == "executing" {
			return "executing"
		}
	}
	return ""
}
