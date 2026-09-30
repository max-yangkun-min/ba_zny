// RunnerLogReader prepares authorized Socket.IO catch-up data. It installs no
// routes or workers. Callers serialize reads for one subscription.
package server

import (
	"context"
	"encoding/json"
	"fmt"
	"reflect"

	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

type RunnerLogReader struct {
	IncludeContext bool
	Workspace      string
	SessionID      string
	offset         int64
	line           uint64
	identity       string
	entries        []sessions.Entry
}

// Read returns complete durable records, with one group of derived events per
// log_seq. The incremental file reader detects atomic replacement and never
// migrates images or modifies the log. Full projections use the REST reducer;
// unchanged polls only read bytes appended since the previous poll.
func (r *RunnerLogReader) Read(ctx context.Context, after uint64) ([]map[string]any, error) {
	entries, offset, line, identity, err := sessions.ReadRootEntriesAfterAt(r.Workspace, r.SessionID, r.offset, r.line, r.identity)
	if err != nil {
		return nil, err
	}
	if len(entries) == 0 && identity == r.identity && (len(r.entries) == 0 || r.entries[len(r.entries)-1].LogSeq <= after) {
		r.offset, r.line = offset, line
		return nil, nil
	}
	all := append([]sessions.Entry(nil), r.entries...)
	if r.identity != "" && identity != r.identity {
		all = nil
	}
	all = append(all, entries...)
	if len(entries) == 0 && (len(all) == 0 || all[len(all)-1].LogSeq <= after) {
		r.offset, r.line, r.identity = offset, line, identity
		return nil, nil
	}
	records := make([]map[string]any, 0, len(all))
	pending := make([]map[string]any, 0)
	controls := map[uint64]map[string]any{}
	for _, entry := range all {
		data, err := json.Marshal(entry)
		if err != nil {
			return nil, err
		}
		var record map[string]any
		if err = json.Unmarshal(data, &record); err != nil {
			return nil, err
		}
		// Marshal intentionally omits synthetic sequence numbers in old logs.
		record["log_seq"] = entry.LogSeq
		records = append(records, record)
		if entry.LogSeq > after {
			if status := sessions.BusinessRunStatus(entry); status != "" {
				if status == "invalid" {
					return nil, fmt.Errorf("invalid business control at log_seq %d", entry.LogSeq)
				}
				name := "chat:end"
				if status == "running" {
					name = "chat:start"
				}
				if status == "waiting_for_input" {
					status = "paused"
				}
				controls[entry.LogSeq] = map[string]any{"type": name, "payload": map[string]any{
					"status": status, "chat_run_id": record["run_id"], "pause_tool_data": record["pause_tool_data"],
				}}
			}
			pending = append(pending, record)
		}
	}
	if len(pending) > 0 {
		projector, err := NewBuilderProjectorFactory(func() *projections.ProjectionBuilder {
			return projections.NewBuilder(projections.BuilderOptions{DisplayNameResolver: projections.DefaultToolDisplayName})
		})
		if err != nil {
			return nil, err
		}
		// Child logs are part of the REST projection. Child records carry no root
		// log_seq, so the baseline omits them and catch-up always resends child
		// turns; this runs only on reconnect.
		full, err := sessions.ReadHistoryAt(r.Workspace, r.SessionID)
		if err != nil {
			return nil, err
		}
		current := snapshotFromEntries(all)
		current.Subagents = full.Subagents
		turns, err := projector.ProjectHistorySnapshot(ctx, current, r.IncludeContext)
		if err != nil {
			return nil, err
		}
		baselineEntries := make([]sessions.Entry, 0)
		for _, entry := range all {
			if entry.LogSeq <= after {
				baselineEntries = append(baselineEntries, entry)
			}
		}
		baseline, err := projector.ProjectHistorySnapshot(ctx, snapshotFromEntries(baselineEntries), r.IncludeContext)
		if err != nil {
			return nil, err
		}
		previous := map[string]projections.TurnProjection{}
		for _, turn := range baseline {
			previous[turn.TurnID] = turn
		}
		visible, err := projections.VisibleHistoryEntries(records, nil)
		if err != nil {
			return nil, err
		}
		visibleSequences := map[any]bool{}
		for _, record := range visible {
			visibleSequences[record["log_seq"]] = true
		}
		for _, record := range pending {
			events := make([]map[string]any, 0)
			if visibleSequences[record["log_seq"]] {
				for _, event := range projections.EventsFromRecord(record) {
					// Turn snapshots carry everything shown inside turns. Forward only
					// events whose client effects live outside them.
					switch event.Type {
					case "task:updated", "workflow:run:start", "workflow:run:end", "bg:tasks_completed",
						"compaction:end", "compaction:error", "compaction:abort", "workspace:changed":
						events = append(events, map[string]any{"type": "log:notification", "payload": map[string]any{
							"event": map[string]any{"type": event.Type, "payload": event.Payload},
						}})
					}
				}
			}
			if control := controls[record["log_seq"].(uint64)]; control != nil {
				events = append(events, control)
			}
			record["events"] = events
		}
		// Snapshots carry all REST fields, including child, answer, compaction and
		// timing annotations. They replace matching turns rather than replay tokens.
		// They ride on the first envelope: every later cursor then already covers
		// them, so a retry after a partial delivery cannot skip them.
		first := pending[0]
		events := make([]map[string]any, 0, len(turns))
		for _, turn := range turns {
			if old, ok := previous[turn.TurnID]; ok && reflect.DeepEqual(old, turn) {
				continue
			}
			events = append(events, map[string]any{"type": "turn:snapshot", "payload": map[string]any{"turn": turn}})
		}
		first["events"] = append(events, first["events"].([]map[string]any)...)
	}
	// Commit read state only after conversion succeeds; delivery failures retry
	// from the caller's unchanged after cursor using the cached durable records.
	r.entries, r.offset, r.line, r.identity = all, offset, line, identity
	return pending, nil
}
