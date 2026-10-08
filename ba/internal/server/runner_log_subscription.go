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
	StatusOnly     bool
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
	if _, err := r.Refresh(); err != nil {
		return nil, err
	}
	return r.ReadCached(ctx, after)
}

// Refresh reads appended bytes once for a shared source. Projection scopes
// copy this immutable batch; no socket performs its own filesystem read.
func (r *RunnerLogReader) Refresh() (bool, error) {
	entries, offset, line, identity, err := sessions.ReadRootEntriesAfterAt(r.Workspace, r.SessionID, r.offset, r.line, r.identity)
	if err != nil {
		return false, err
	}
	replaced := r.identity != "" && (identity != r.identity || offset < r.offset || line < r.line)
	if replaced {
		r.entries = nil
	}
	r.entries = append(r.entries, entries...)
	r.offset, r.line, r.identity = offset, line, identity
	return replaced, nil
}

func (r *RunnerLogReader) ReadCached(ctx context.Context, after uint64) ([]map[string]any, error) {
	all := r.entries
	if len(all) == 0 || all[len(all)-1].LogSeq <= after {
		return nil, nil
	}
	records := make([]map[string]any, 0, len(all))
	pending := make([]map[string]any, 0)
	controls := map[uint64]map[string]any{}
	manualRuns := map[string]bool{}
	manualTerminals := map[string]bool{}
	activeManualRun := ""
	notification := func(kind string, payload map[string]any) map[string]any {
		return map[string]any{"type": "log:notification", "payload": map[string]any{
			"event": map[string]any{"type": kind, "payload": payload},
		}}
	}
	for _, entry := range all {
		data, err := displayHistoryEntry(entry).MarshalJSON()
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
		runID, _ := record["run_id"].(string)
		if entry.Kind == "run_start" {
			activeManualRun = ""
			var spec struct {
				StartReason string `json:"start_reason"`
			}
			_ = json.Unmarshal(entry.Extra["run_spec"], &spec)
			if spec.StartReason == "manual-compaction" {
				manualRuns[runID] = true
				activeManualRun = runID
			}
		}
		if (entry.Kind == "compaction" || entry.Kind == "tool_result_archive") && activeManualRun != "" {
			for _, event := range projections.EventsFromRecord(record) {
				if event.Type == "compaction:end" || event.Type == "compaction:error" || event.Type == "compaction:abort" {
					event.Payload["run_id"] = activeManualRun
					manualTerminals[activeManualRun] = true
					if entry.LogSeq > after {
						controls[entry.LogSeq] = notification(event.Type, event.Payload)
					}
				}
			}
		}
		if entry.Kind == "run_end" && runID == activeManualRun {
			activeManualRun = ""
		}
		if entry.LogSeq > after {
			// Admission rejection never creates a business run. Both this receipt
			// and an admitted manual run's durable end settle the accepted ticket,
			// including runner loss before a compaction record could be written.
			if entry.Kind == "run_rejected" && record["start_reason"] == "manual-compaction" {
				controls[entry.LogSeq] = notification("compaction:error", map[string]any{
					"run_id": runID, "trigger": "manual", "reason": record["reason"], "admitted": false,
				})
			} else if entry.Kind == "run_end" && manualRuns[runID] && !manualTerminals[runID] {
				kind := "compaction:end"
				if record["status"] == "failed" {
					kind = "compaction:error"
				}
				if record["status"] == "interrupted" {
					kind = "compaction:abort"
				}
				controls[entry.LogSeq] = notification(kind, map[string]any{
					"run_id": runID, "trigger": "manual", "reason": record["finish_reason"],
				})
			}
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
					"result": record["structured_result"], "finish_reason": record["finish_reason"],
					"output": record["output"], "duration_ms": record["duration_ms"],
				}}
			}
			pending = append(pending, record)
		}
	}
	for _, record := range pending {
		events := make([]map[string]any, 0, 1)
		if control := controls[record["log_seq"].(uint64)]; control != nil {
			events = append(events, control)
		}
		record["events"] = events
	}
	if len(pending) > 0 && !r.StatusOnly {
		projector, err := NewBuilderProjectorFactory(func() *projections.ProjectionBuilder {
			return projections.NewBuilder(projections.BuilderOptions{DisplayNameResolver: projections.DefaultToolDisplayName})
		})
		if err != nil {
			return nil, err
		}
		// Child logs are part of the REST projection. Child records carry no root
		// log_seq, so the baseline omits them and catch-up always resends child
		// turns; this runs only on reconnect.
		full, err := sessions.ReadHistoryWithRootAt(r.Workspace, r.SessionID, all)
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
					case "loop:tool_bridge":
						// Commands also exist without a display turn (skill uploads).
						// Preserve the raw owner-only delivery and its history ID;
						// the SDK deduplicates it against /turn-commands and blocks.
						if r.IncludeContext {
							events = append(events, map[string]any{"type": event.Type, "payload": event.Payload})
						}
					case "task:updated", "workflow:run:start", "workflow:run:end", "bg:tasks_completed",
						"compaction:end", "compaction:error", "compaction:abort", "workspace:changed", "artifact:created":
						// Manual terminals are control notifications, including on
						// archived branches and status-only subscriptions.
						if (record["kind"] == "compaction" || record["kind"] == "tool_result_archive") && controls[record["log_seq"].(uint64)] != nil {
							continue
						}
						events = append(events, notification(event.Type, event.Payload))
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
	return pending, nil
}

// ProjectTemporary converts runner overlays into the existing raw event wire
// format. start_step is supplied by the delivery cursor, not mutable projector
// state, so an emit failure can retry the exact same event including loop:turn.
// Durable records are projected by Read, never by Python or this method.
func (r *RunnerLogReader) ProjectTemporary(event map[string]any) ([]map[string]any, error) {
	events := make([]map[string]any, 0, 2)
	if event["session_id"] != r.SessionID {
		return nil, fmt.Errorf("temporary event belongs to another session")
	}
	if event["kind"] == "replay:playback" {
		return r.projectReplayPlayback(event)
	}
	// These are transient status/progress events, with no root step cursor.
	switch event["kind"] {
	case "compaction:start", "compaction:error", "compaction:abort", "bg:started", "workflow:log", "workflow:step":
		payload, _ := event["payload"].(map[string]any)
		if payload == nil {
			payload = map[string]any{}
		}
		return []map[string]any{{"type": event["kind"], "payload": payload}}, nil
	case "llm_delta", "llm_reset":
	default:
		return events, nil
	}
	step, ok := event["step_log_seq"].(float64)
	if !ok || step <= 0 || step != float64(uint64(step)) {
		return nil, fmt.Errorf("invalid temporary step cursor")
	}
	var boundary *sessions.Entry
	persistedTurns := map[string]bool{}
	for i := len(r.entries) - 1; i >= 0; i-- {
		entry := &r.entries[i]
		if entry.Kind == "message" {
			persistedTurns[entry.ID] = true
		}
		if entry.LogSeq > uint64(step) && (entry.Kind == "step_end" || entry.Kind == "run_end" || entry.Kind == "truncate") {
			return events, nil
		}
		if entry.LogSeq == uint64(step) && entry.Kind == "step_start" {
			boundary = entry
			break
		}
	}
	if boundary == nil {
		return events, nil
	}
	var turnID string
	_ = json.Unmarshal(boundary.Extra["turn_id"], &turnID)
	// The assistant message is durable before tools finish/step_end. Delayed
	// Redis deltas must not overwrite that authoritative snapshot meanwhile.
	if persistedTurns[turnID] {
		return events, nil
	}
	loop := boundary.LoopName
	if loop == "" {
		loop = "root"
	}
	wire := func(kind string, payload map[string]any) map[string]any {
		payload["loop_name"] = loop
		payload["turn_id"] = turnID
		return map[string]any{"type": kind, "payload": payload}
	}
	switch event["kind"] {
	case "llm_reset":
		events = append(events, wire("llm:stream:reset", map[string]any{}))
	case "llm_delta":
		payload, _ := event["payload"].(map[string]any)
		if event["start_step"] == true {
			if turnID == "" {
				return nil, fmt.Errorf("step_start has no turn_id")
			}
			turn := map[string]any{}
			if model, ok := payload["model"].(string); ok && model != "" {
				turn["model"] = model
			}
			events = append(events, wire("loop:turn", turn))
		}
		kind, _ := payload["type"].(string)
		if kind == "" {
			kind = "llm:content:delta"
		}
		delta := map[string]any{}
		switch kind {
		case "llm:content:delta", "llm:thinking:delta":
			delta["content"], _ = payload["content"].(string)
		case "llm:tool_call:created":
			id, _ := payload["id"].(string)
			name, _ := payload["name"].(string)
			if id == "" || name == "" {
				return nil, fmt.Errorf("temporary tool call requires id and name")
			}
			delta["id"] = id
			delta["function"] = map[string]any{"name": name, "arguments": ""}
			delta["display_name"] = projections.DefaultToolDisplayName(name)
		case "llm:tool_call:arguments:delta":
			delta["id"], _ = payload["id"].(string)
			delta["arguments_delta"], _ = payload["arguments_delta"].(string)
		default:
			return nil, fmt.Errorf("unsupported temporary LLM event %q", kind)
		}
		for _, key := range []string{"first_token_ms", "started_at"} {
			if value, ok := payload[key]; ok {
				delta[key] = value
			}
		}
		events = append(events, wire(kind, delta))
	}
	return events, nil
}

// Replay playback has its own ephemeral lifecycle. It never creates root
// run_start/run_end records and cannot affect R4 business consumption.
func (r *RunnerLogReader) projectReplayPlayback(event map[string]any) ([]map[string]any, error) {
	events := make([]map[string]any, 0, 2)
	wire, _ := event["payload"].(map[string]any)
	payload, _ := wire["payload"].(map[string]any)
	name, _ := wire["type"].(string)
	playbackID, _ := payload["playback_id"].(string)
	if playbackID == "" {
		return nil, fmt.Errorf("replay event requires playback identity")
	}
	switch name {
	case "replay:start", "replay:end", "replay:state", "loop:turn", "llm:content:delta", "llm:thinking:delta", "llm:tool_call:created", "llm:tool_call:arguments:delta", "llm:response:done", "tool:result:done", "workspace:changed":
	default:
		return events, nil
	}
	boundary, ok := wire["after_run_log_seq"].(float64)
	if !ok || boundary < 0 || boundary != float64(uint64(boundary)) {
		return nil, fmt.Errorf("invalid replay control boundary")
	}
	turnID, _ := payload["turn_id"].(string)
	persisted := false
	for _, entry := range r.entries {
		if entry.LogSeq > uint64(boundary) && entry.Kind == "run_start" && sessions.BusinessRunStatus(entry) == "running" {
			return events, nil
		}
		if turnID != "" && entry.Kind == "message" && entry.ID == turnID {
			persisted = true
		}
	}
	lifecycle := name == "replay:start" || name == "replay:end" || name == "replay:state" || name == "workspace:changed"
	if !lifecycle {
		if turnID == "" || persisted {
			return events, nil
		}
		if event["start_turn"] == true && name != "loop:turn" {
			loop, _ := payload["loop_name"].(string)
			if loop == "" {
				loop = "root"
			}
			events = append(events, map[string]any{"type": "loop:turn", "payload": map[string]any{"loop_name": loop, "turn_id": turnID, "replayed": true, "playback_id": playbackID}})
		}
	}
	if name == "llm:tool_call:created" {
		function, _ := payload["function"].(map[string]any)
		toolName, _ := function["name"].(string)
		if toolName != "" {
			payload["display_name"] = projections.DefaultToolDisplayName(toolName)
		}
	}
	events = append(events, map[string]any{"type": name, "payload": payload})
	return events, nil
}
