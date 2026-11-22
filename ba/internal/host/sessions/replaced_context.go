package sessions

import "encoding/json"

// ReplaceContextSnapshots affects model input only. Durable history stays intact.
// Sources opting into replace_previous always publish complete snapshots, so
// earlier snapshots (including failed selections) are no longer model input.
func ReplaceContextSnapshots(entries []Entry) []Entry {
	latest := map[string]int{}
	keys := make([]string, len(entries))
	for i, entry := range entries {
		if entry.Kind != "context" {
			continue
		}
		var source map[string]any
		if json.Unmarshal(entry.Extra["source"], &source) != nil {
			continue
		}
		loop := entry.LoopName
		if loop == "" {
			loop = "root"
		}
		_, _, identity := contextIdentityFromSource(source, entry.ID)
		key := loop + "\x00" + identity
		keys[i] = key
		if ReplacesPreviousContext(source) {
			latest[key] = i
		}
	}
	result := make([]Entry, 0, len(entries))
	for i, entry := range entries {
		if position, replaced := latest[keys[i]]; !replaced || i >= position {
			result = append(result, entry)
		}
	}
	return result
}

// ReplacesPreviousContext identifies complete replacements, including removals.
func ReplacesPreviousContext(source map[string]any) bool {
	data, _ := source["data"].(map[string]any)
	return data["replace_previous"] == true
}
