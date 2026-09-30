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
