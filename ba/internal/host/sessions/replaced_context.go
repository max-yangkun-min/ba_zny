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
		var source struct {
			Kind string `json:"kind"`
			Key  string `json:"key"`
			Data struct {
				Replace bool `json:"replace_previous"`
			} `json:"data"`
		}
		if json.Unmarshal(entry.Extra["source"], &source) != nil || !source.Data.Replace {
			continue
		}
		loop := entry.LoopName
		if loop == "" {
			loop = "root"
		}
		key := loop + "\x00" + source.Kind + "\x00" + source.Key
		keys[i] = key
		latest[key] = i
	}
	result := make([]Entry, 0, len(entries))
	for i, entry := range entries {
		if keys[i] == "" || latest[keys[i]] == i {
			result = append(result, entry)
		}
	}
	return result
}
