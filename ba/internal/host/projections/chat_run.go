package projections

import "time"

// Messages carry the owning root execution even when an additional user input
// splits its replies into separate display blocks.
func (r *HistoryReducer) readChatRun(entry map[string]any) {
	kind := asString(entry["kind"])
	if (kind != "run_start" && kind != "run_end") || IsCompactionRunControl(entry) || stringOrDefault(entry["loop_name"], "root") != "root" {
		return
	}
	id := asString(entry["run_id"])
	if id == "" {
		return
	}
	run := r.chatRuns[id]
	if kind == "run_start" {
		if run == nil {
			r.chatRuns[id] = &RunTiming{RunID: id, Scope: "chat", LoopID: "root", Status: "incomplete", StartedAt: optionalStringValue(entry["timestamp"])}
		}
		return
	}
	terminal := r.ChatRunAtEnd(entry)
	if terminal == nil {
		return
	}
	r.chatRuns[id] = terminal
	for _, idx := range r.activeChatTurns[id] {
		// The log publishes one timing update for the run. Only changed
		// message content needs another snapshot.
		r.projections[idx].ChatRun = terminal
	}
	if terminal.Status != "paused" {
		delete(r.activeChatTurns, id)
	}
}

// ChatRunAtEnd projects this specific terminal record, including an earlier
// pause when a later stop for the same run is already present in history.
func (r *HistoryReducer) ChatRunAtEnd(entry map[string]any) *RunTiming {
	id := asString(entry["run_id"])
	run := r.chatRuns[id]
	status := asString(entry["status"])
	switch status {
	case "completed", "failed":
	case "interrupted":
		status = "cancelled"
	case "waiting_for_input":
		status = "paused"
	default:
		return nil
	}
	terminal := &RunTiming{RunID: id, Scope: "chat", LoopID: "root", Status: status, DurationMS: roundedNonNegativeIntPtr(entry["duration_ms"])}
	if run != nil {
		terminal.StartedAt = run.StartedAt
		if terminal.DurationMS == nil && run.StartedAt != nil {
			start, startErr := time.Parse(time.RFC3339Nano, *run.StartedAt)
			end, endErr := time.Parse(time.RFC3339Nano, asString(entry["timestamp"]))
			if startErr == nil && endErr == nil && !end.Before(start) {
				ms := int(end.Sub(start).Milliseconds())
				terminal.DurationMS = &ms
			}
		}
	}
	return terminal
}

func (r *HistoryReducer) attachChatRun(turn *TurnProjection, entry map[string]any) {
	id := asString(entry["input_run_id"])
	if turn.LoopID != "root" || turn.Role == RoleSystem || id == "" {
		return
	}
	turn.ChatRun = r.chatRuns[id]
	if turn.ChatRun == nil || turn.ChatRun.Status == "incomplete" || turn.ChatRun.Status == "paused" {
		r.activeChatTurns[id] = append(r.activeChatTurns[id], len(r.projections))
	}
}
