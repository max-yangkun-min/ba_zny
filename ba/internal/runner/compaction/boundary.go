package compaction

func recentToolBoundary(entries []item) int {
	boundary, pairs := len(entries), 0
	results := map[string]int{}
	for i := len(entries) - 1; i >= 0; i-- {
		message := entries[i].message
		if message["role"] == "tool" {
			results[asString(message["tool_call_id"])] = i
			continue
		}
		calls, _ := message["tool_calls"].([]any)
		if message["role"] != "assistant" || len(calls) == 0 {
			continue
		}
		complete := true
		matched := 0
		for _, raw := range calls {
			call, _ := raw.(map[string]any)
			id := asString(call["id"])
			if result, ok := results[id]; id == "" || !ok || result <= i {
				complete = false
			} else {
				matched++
			}
			delete(results, id)
		}
		if pairs < 3 || !complete {
			boundary = i
		}
		pairs += matched
	}
	return boundary
}

func summaryBoundary(entries []item, budget, protected int, count func([]item) int) int {
	if protected < len(entries) && count(entries[protected:]) <= budget {
		return protected
	}
	keep := len(entries)
	for i := len(entries) - 1; i >= 0; i-- {
		if entries[i].message["role"] == "tool" {
			continue
		}
		if count(entries[i:]) > budget {
			break
		}
		keep = i
	}
	return keep
}
