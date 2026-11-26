package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"sort"

	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

type RunnerLogReader struct {
	IncludeContext   bool
	StatusOnly       bool
	Workspace        string
	SessionID        string
	offset           int64
	line             uint64
	identity         string
	entries          []sessions.Entry
	projections      map[readerScope]*durableProjection
	steps            map[uint64]sessions.Entry
	messages         map[string]bool
	closed           uint64
	businessStart    sessions.Entry
	branchTip        string
	trailingChildren bool
}

// Read returns durable replay envelopes, with one group of derived events per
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
	entries, offset, line, identity, err := sessions.ReadRootProjectionEntriesAfterAt(context.Background(), r.Workspace, r.SessionID, r.offset, r.line, r.identity)
	if err != nil {
		return false, err
	}
	replaced := r.identity != "" && (identity != r.identity || offset < r.offset || line < r.line)
	if replaced {
		r.entries = nil
		r.steps = nil
		r.messages = nil
		r.closed = 0
		r.businessStart = sessions.Entry{}
		r.branchTip = ""
	}
	if r.steps == nil {
		r.steps = map[uint64]sessions.Entry{}
		r.messages = map[string]bool{}
	}
	boundary := sessions.ImportBoundaryLogSeq(sessions.History{Entries: entries})
	for _, entry := range entries {
		switch entry.Kind {
		case "step_start":
			r.steps[entry.LogSeq] = entry
		case "step_end", "run_end", "truncate":
			r.closed = entry.LogSeq
		case "message":
			r.messages[entry.ID] = true
		}
		if entry.LogSeq > boundary && entry.Kind == "run_start" && sessions.BusinessRunStatus(entry) == "running" {
			r.businessStart = entry
		}
		switch entry.Kind {
		case "rewind_marker", "truncate", "tool_result_archive":
			replaced = true
		case "compaction":
			replaced = replaced || entry.ID != ""
		}
		if entry.ActivateBranch != nil && !*entry.ActivateBranch {
			replaced = true
		}
		isNode := !sessions.IsDetachedAnnotation(entry.Kind) && !sessions.IsCompactionAnnotation(entry)
		switch entry.Kind {
		case "session_header", "run_start", "step_start", "step_end", "loop_started", "loop_ended", "run_end", "truncate", "rewind_marker":
			isNode = false
		}
		if r.trailingChildren && (isNode || entry.Kind == "loop_started" || entry.Kind == "loop_ended") {
			replaced = true
		}
		if isNode && entry.ID != "" {
			if r.branchTip != "" && entry.ParentID != r.branchTip {
				replaced = true
			}
			r.branchTip = entry.ID
		}
		if entry.Kind == "rewind_marker" {
			r.branchTip = entry.TargetID
		}
	}
	if replaced {
		r.projections = nil
	}
	r.entries = append(r.entries, entries...)
	r.offset, r.line, r.identity = offset, line, identity
	return replaced, nil
}

type readerScope struct{ context, status bool }
type durableProjection struct {
	reducer                     *projections.HistoryReducer
	activeQuestions             []sessions.PendingQuestion
	records                     []durableRecord
	processed                   int
	manualRuns, manualTerminals map[string]bool
	activeManualRun             string
}

// A replay envelope owns only cursor metadata and derived events. The stream
// actor never delivers raw message/tool bodies; those remain in r.entries for
// branch rebuilds and recovery instead of being retained again in each scope.
type durableRecord struct {
	kind   string
	epoch  any
	logSeq uint64
	events []map[string]any
}

func (r *RunnerLogReader) ReadCached(ctx context.Context, after uint64) ([]map[string]any, error) {
	if len(r.entries) == 0 || r.entries[len(r.entries)-1].LogSeq <= after {
		return nil, nil
	}
	p, initial, err := r.currentProjection(ctx)
	if err != nil {
		return nil, err
	}
	first := sort.Search(len(p.records), func(i int) bool { return p.records[i].logSeq > after })
	pending := make([]map[string]any, 0, len(p.records)-first)
	snapshots := map[string]projections.TurnProjection{}
	snapshotRecord := map[string]int{}
	timedRuns := map[string]bool{}
	for _, record := range p.records[first:] {
		copy := map[string]any{"kind": record.kind, "log_seq": record.logSeq}
		if record.kind == "truncate" {
			copy["epoch"] = record.epoch
		}
		events := []map[string]any{}
		for _, event := range record.events {
			if event["type"] == "turn:snapshot" {
				turn := event["payload"].(map[string]any)["turn"].(projections.TurnProjection)
				snapshots[turn.TurnID] = turn
				snapshotRecord[turn.TurnID] = len(pending)
			} else {
				events = append(events, event)
				if event["type"] == "chat:end" {
					if run, ok := event["payload"].(map[string]any)["chat_run"].(*projections.RunTiming); ok {
						timedRuns[run.RunID] = true
					}
				}
			}
		}
		copy["events"] = events
		pending = append(pending, copy)
	}
	if initial && after > 0 && !r.StatusOnly {
		end := sort.Search(len(r.entries), func(i int) bool { return r.entries[i].LogSeq > after })
		projector, _ := NewBuilderProjectorFactory(func() *projections.ProjectionBuilder {
			return projections.NewBuilder(projections.BuilderOptions{DisplayNameResolver: projections.DefaultToolDisplayName})
		})
		entries, err := r.materialized(r.entries[:end])
		if err != nil {
			return nil, err
		}
		baseline, err := projector.ProjectHistorySnapshot(ctx, snapshotFromEntries(entries), r.IncludeContext)
		if err != nil {
			return nil, err
		}
		at := map[string]projections.TurnProjection{}
		for _, turn := range baseline {
			at[turn.TurnID] = turn
		}
		for _, turn := range p.reducer.Turns() {
			current, collected := snapshots[turn.TurnID]
			if !collected {
				current = turn
			}
			previous, exists := at[turn.TurnID]
			if exists && current.ChatRun != nil && previous.ChatRun != nil &&
				current.ChatRun.RunID == previous.ChatRun.RunID && timedRuns[current.ChatRun.RunID] {
				previous.ChatRun = current.ChatRun
			}
			if exists && reflect.DeepEqual(previous, current) {
				delete(snapshots, turn.TurnID)
				continue
			}
			if collected || len(pending) == 0 {
				continue
			}
			// The turn changed after the cursor, but its snapshot rides on a
			// record the cursor already passed (a tool result mutates a turn
			// whose own record is older). Deliver the final state with the
			// first pending record so the client does not advance past it.
			snapshots[turn.TurnID] = turn
			snapshotRecord[turn.TurnID] = 0
		}
	}
	// Snapshots stay on individual records, not one envelope. A record is
	// delivered as one log:record, so a retry from a cursor at or after that
	// record already has the snapshot, and a retry from an earlier cursor
	// collects it again. Hoisting every snapshot into a single record made one
	// long replay grow with the whole session.
	if len(snapshots) > 0 && len(pending) > 0 {
		turns := make([]projections.TurnProjection, 0, len(snapshots))
		for _, turn := range snapshots {
			turns = append(turns, turn)
		}
		sort.Slice(turns, func(i, j int) bool { return turns[i].Sequence < turns[j].Sequence })
		byRecord := map[int][]map[string]any{}
		for _, turn := range turns {
			index := snapshotRecord[turn.TurnID]
			byRecord[index] = append(byRecord[index], map[string]any{"type": "turn:snapshot", "payload": map[string]any{"turn": turn}})
		}
		for index, events := range byRecord {
			pending[index]["events"] = append(events, pending[index]["events"].([]map[string]any)...)
		}
	}
	return pending, nil
}

// currentProjection is owned by the session actor and shared by REST and replay.
func (r *RunnerLogReader) currentProjection(ctx context.Context) (*durableProjection, bool, error) {
	scope := readerScope{r.IncludeContext, r.StatusOnly}
	if r.projections == nil {
		r.projections = map[readerScope]*durableProjection{}
	}
	p := r.projections[scope]
	initial := p == nil
	if p == nil {
		p = &durableProjection{manualRuns: map[string]bool{}, manualTerminals: map[string]bool{}}
		r.projections[scope] = p
	}
	if err := r.updateProjection(ctx, p); err != nil {
		delete(r.projections, scope)
		return nil, false, err
	}

	return p, initial, nil
}

func (r *RunnerLogReader) updateProjection(ctx context.Context, p *durableProjection) error {
	if p.processed == len(r.entries) {
		return nil
	}
	notification := func(kind string, payload map[string]any) map[string]any {
		return map[string]any{"type": "log:notification", "payload": map[string]any{"event": map[string]any{"type": kind, "payload": payload}}}
	}
	records := []durableRecord{}
	nodes, annotations := []map[string]any{}, []map[string]any{}
	visibleIDs := map[string]bool{}
	initial := p.processed == 0
	entries := r.entries[p.processed:]
	if !r.StatusOnly {
		var err error
		entries, err = r.materialized(entries)
		if err != nil {
			return err
		}
	}
	if initial && !r.StatusOnly {
		full, err := sessions.ReadHistoryWithRootAt(r.Workspace, r.SessionID, entries)
		if err != nil {
			return err
		}
		r.trailingChildren = false
		for _, children := range full.Subagents {
			for _, child := range children {
				if child.ParentID == "" {
					r.trailingChildren = true
				}
			}
		}
		snapshot := snapshotFromEntries(entries)
		snapshot.Subagents = full.Subagents
		store, err := snapshotHistoryInput(snapshot, r.IncludeContext)
		if err != nil {
			return err
		}
		p.activeQuestions = store.ActiveQuestions
		p.reducer, err = projections.NewBuilder(projections.BuilderOptions{DisplayNameResolver: projections.DefaultToolDisplayName}).NewHistoryReducer(store)
		if err != nil {
			return err
		}
		for _, record := range projections.MergeHistoryEntries(store.AllEntries) {
			id, _ := record["id"].(string)
			visibleIDs[id] = true
		}
	}
	// Idless maintenance controls use the same selected branch as REST. Only
	// build this view when the new batch contains maintenance facts; strip
	// recovery specs before branch projection to avoid decoding frozen prompts.
	var selectedMaintenance map[uint64]bool
	for _, entry := range entries {
		if sessions.IsCompactionRunControl(entry) || entry.Kind == "compaction" || entry.Kind == "tool_result_archive" {
			selectedMaintenance = make(map[uint64]bool)
			view := make([]sessions.Entry, len(r.entries))
			for i, item := range r.entries {
				view[i] = displayHistoryEntry(item)
			}
			for _, item := range sessions.AnswerBranchEntries(sessions.HistoryFromEntries(view)) {
				selectedMaintenance[item.LogSeq] = true
			}
			break
		}
	}
	boundary := sessions.ImportBoundaryLogSeq(sessions.History{Entries: r.entries})
	// A poll can contain the last tool result and run_end together. Publish
	// content changes before the terminal clock so each cursor owns its data.
	processed := p.processed
	questionsChanged := false
	flushLive := func() error {
		if len(nodes)+len(annotations) == 0 {
			return nil
		}
		if err := p.reducer.Append(nodes, annotations); err != nil {
			return err
		}
		if questionsChanged {
			p.activeQuestions = sessions.ActiveQuestions(sessions.HistoryFromEntries(r.entries[:processed]))
			questionsChanged = false
		}
		p.reducer.ReconcileQuestions(p.activeQuestions)
		nodes, annotations = nil, nil
		last := &records[len(records)-1]
		var snapshots []map[string]any
		for _, turn := range p.reducer.Changed() {
			snapshots = append(snapshots, map[string]any{"type": "turn:snapshot", "payload": map[string]any{"turn": turn}})
		}
		last.events = append(snapshots, last.events...)
		return nil
	}
	for i, entry := range entries {
		if entry.LogSeq < boundary {
			switch entry.Kind {
			case "run_start", "run_end", "run_preparation", "run_rejected":
				records = append(records, durableRecord{kind: entry.Kind, logSeq: entry.LogSeq})
				continue
			}
		}
		if entry.Kind == "run_end" {
			if err := flushLive(); err != nil {
				return err
			}
		}
		processed = p.processed + i + 1
		status := sessions.BusinessRunStatus(entry)
		questionsChanged = questionsChanged || status == "waiting_for_input" || len(p.activeQuestions) > 0 &&
			(status != "" || entry.Kind == "ask_user_answer" || entry.Kind == "loop_ended")
		var runID string
		_ = json.Unmarshal(entry.Extra["run_id"], &runID)
		legacyManualEnd := entry.Kind == "run_end" && p.manualRuns[runID]
		if (sessions.IsCompactionRunControl(entry) || sessions.IsCompactionAnnotation(entry)) && !selectedMaintenance[entry.LogSeq] && !legacyManualEnd {
			records = append(records, durableRecord{kind: entry.Kind, logSeq: entry.LogSeq})
			continue
		}
		// Status subscribers advance through messages without displaying their
		// bodies or message-derived workspace/artifact notifications.
		if r.StatusOnly && entry.Kind == "message" {
			records = append(records, durableRecord{kind: entry.Kind, logSeq: entry.LogSeq})
			continue
		}
		raw, err := displayHistoryEntry(entry).MarshalJSON()
		if err != nil {
			return err
		}
		var record map[string]any
		if err = json.Unmarshal(raw, &record); err != nil {
			return err
		}
		var reducerRecord map[string]any
		if !initial && !r.StatusOnly {
			decoder := json.NewDecoder(bytes.NewReader(raw))
			decoder.UseNumber()
			if err = decoder.Decode(&reducerRecord); err != nil {
				return err
			}
		}
		record["log_seq"] = entry.LogSeq
		var control map[string]any

		if entry.Kind == "run_start" {
			p.activeManualRun = ""
			var spec struct {
				StartReason string `json:"start_reason"`
			}
			_ = json.Unmarshal(entry.Extra["run_spec"], &spec)
			if spec.StartReason == "manual-compaction" && !sessions.IsCompactionRunControl(entry) {
				p.manualRuns[runID] = true
				p.activeManualRun = runID
			}
		}
		if (entry.Kind == "compaction" || entry.Kind == "tool_result_archive") && p.activeManualRun != "" {
			for _, event := range projections.EventsFromRecord(record) {
				if event.Type == "compaction:end" || event.Type == "compaction:error" || event.Type == "compaction:abort" {
					event.Payload["run_id"] = p.activeManualRun
					p.manualTerminals[p.activeManualRun] = true
					control = notification(event.Type, event.Payload)
				}
			}
		}
		if entry.Kind == "compaction" || entry.Kind == "tool_result_archive" {
			for _, event := range projections.EventsFromRecord(record) {
				if event.Type != "compaction:start" {
					if id, ok := event.Payload["compaction_id"].(string); ok && id != "" {
						p.manualTerminals[id] = true
					}
				}
			}
		}
		if entry.Kind == "run_end" && runID == p.activeManualRun {
			p.activeManualRun = ""
		}
		if entry.Kind == "run_rejected" && record["start_reason"] == "manual-compaction" {
			control = notification("compaction:error", map[string]any{
				"run_id": runID, "trigger": "manual", "reason": record["reason"], "admitted": false,
			})
		} else if entry.Kind == "run_end" && p.manualRuns[runID] && !p.manualTerminals[runID] {
			kind := "compaction:end"
			if record["status"] == "failed" {
				kind = "compaction:error"
			}
			if record["status"] == "interrupted" {
				kind = "compaction:abort"
			}
			reason := record["finish_reason"]
			if message, ok := record["error"].(string); kind == "compaction:error" && ok && message != "" {
				reason = message
			}
			control = notification(kind, map[string]any{
				"run_id": runID, "trigger": "manual", "reason": reason,
			})
		}
		if entry.Kind == "run_preparation" {
			control = map[string]any{"type": "chat:preparation", "payload": map[string]any{"run_id": runID, "preparation_error": sessions.PreparationFromEntry(entry)}}
		}
		if status := sessions.BusinessRunStatus(entry); status != "" {
			if status == "invalid" {
				return fmt.Errorf("invalid business control at log_seq %d", entry.LogSeq)
			}
			name := "chat:end"
			if status == "running" {
				name = "chat:start"
			}
			if status == "waiting_for_input" {
				status = "paused"
			}
			payload := map[string]any{
				"status": status, "chat_run_id": record["run_id"], "pause_tool_data": record["pause_tool_data"],
				"result": record["structured_result"], "finish_reason": record["finish_reason"],
				"output": record["output"], "duration_ms": record["duration_ms"],
			}
			if message, ok := record["error"].(string); ok && message != "" {
				payload["error"] = message
			}
			control = map[string]any{"type": name, "payload": payload}
			if !r.StatusOnly && entry.Kind == "run_end" {
				if timing := p.reducer.ChatRunAtEnd(record); timing != nil {
					payload["chat_run"] = timing
				}
			}
		}

		events := []map[string]any{}
		if !r.StatusOnly && entry.Kind == "step_end" {
			if turn, ok := record["turn_id"].(string); ok && turn != "" && !r.messages[turn] {
				events = append(events, map[string]any{"type": "turn:discard", "payload": map[string]any{"turn_id": turn}})
			}
		}
		if entry.Kind == "run_start" || entry.Kind == "run_end" || entry.Kind == "run_rejected" {
			events = append(events, map[string]any{"type": "chat:preparation", "payload": map[string]any{"run_id": runID, "preparation_error": nil}})
		}
		// Economic maintenance has a durable identity even before a summary
		// exists. Replay its standard lifecycle to status-only consumers too.
		maintenanceControl := sessions.IsCompactionRunControl(entry) && !legacyManualEnd
		if maintenanceControl && entry.Kind == "run_end" && p.manualTerminals[runID] {
			maintenanceControl = false
		}
		if maintenanceControl || sessions.IsCompactionAnnotation(entry) {
			for _, event := range projections.EventsFromRecord(record) {
				events = append(events, map[string]any{"type": event.Type, "payload": event.Payload})
			}
		}
		if r.StatusOnly && selectedMaintenance[entry.LogSeq] && entry.ID != "" &&
			(entry.Kind == "compaction" || entry.Kind == "tool_result_archive") {
			for _, event := range projections.EventsFromRecord(record) {
				events = append(events, map[string]any{"type": event.Type, "payload": map[string]any{
					"compaction_id": event.Payload["compaction_id"], "trigger": event.Payload["trigger"],
					"reason": event.Payload["reason"], "durable": true,
				}})
			}
		}
		id, _ := record["id"].(string)
		visible := !initial || visibleIDs[id]
		if !r.StatusOnly {
			if visible && !sessions.IsCompactionAnnotation(entry) && !sessions.IsCompactionRunControl(entry) {
				for _, event := range projections.EventsFromRecord(record) {
					switch event.Type {
					case "loop:tool_bridge":
						if r.IncludeContext {
							events = append(events, map[string]any{"type": event.Type, "payload": event.Payload})
						}
					case "task:updated", "workflow:run:start", "workflow:run:end", "bg:tasks_completed",
						"compaction:end", "compaction:error", "compaction:abort", "workspace:changed", "artifact:created", "system:notification":
						if (record["kind"] == "compaction" || record["kind"] == "tool_result_archive") && control != nil {
							continue
						}
						events = append(events, notification(event.Type, event.Payload))
					}
				}
			}
		}
		if control != nil {
			events = append(events, control)
		}
		redactContext(reducerRecord, r.IncludeContext)
		envelope := durableRecord{kind: entry.Kind, logSeq: entry.LogSeq, events: events}
		if entry.Kind == "truncate" {
			envelope.epoch = record["epoch"]
		}
		records = append(records, envelope)
		if reducerRecord == nil {
			continue
		}
		if sessions.IsDetachedAnnotation(entry.Kind) {
			annotations = append(annotations, reducerRecord)
		} else {
			nodes = append(nodes, reducerRecord)
		}
		if entry.Kind == "run_end" {
			if err := flushLive(); err != nil {
				return err
			}
		}
	}
	if err := flushLive(); err != nil {
		return err
	}
	if initial && !r.StatusOnly && len(records) > 0 {
		// The first projection is one big batch. Spread snapshots over
		// the records that created the turns so a full replay does not
		// turn one record into the whole session's payload. A client
		// starts from log_seq 0 and receives every record, so no record
		// is skipped on the way.
		byID := make(map[string]int, len(records))
		for i, entry := range entries {
			if id := entry.ID; id != "" {
				byID[id] = i
			}
		}
		attached := map[int][]map[string]any{}
		for _, turn := range p.reducer.Changed() {
			event := map[string]any{"type": "turn:snapshot", "payload": map[string]any{"turn": turn}}
			index, ok := byID[turn.TurnID]
			if !ok {
				index = len(records) - 1
			}
			attached[index] = append(attached[index], event)
		}
		for index, events := range attached {
			records[index].events = append(events, records[index].events...)
		}
	}
	p.records = append(p.records, records...)
	p.processed = len(r.entries)
	return ctx.Err()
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
	switch event["kind"] {
	case "compaction:start", "compaction:error", "compaction:abort", "bg:started", "workflow:log", "workflow:step", "workspace:changed":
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
	boundary, found := r.steps[uint64(step)]
	if !found || r.closed > uint64(step) {
		return events, nil
	}
	var turnID string
	_ = json.Unmarshal(boundary.Extra["turn_id"], &turnID)
	if r.messages[turnID] {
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
			var stepRun, activeRun string
			_ = json.Unmarshal(boundary.Extra["run_id"], &stepRun)
			_ = json.Unmarshal(r.businessStart.Extra["run_id"], &activeRun)
			if loop == "root" && stepRun != "" && stepRun == activeRun && r.businessStart.Timestamp != "" {
				turn["chat_run_id"], turn["run_started_at"] = stepRun, r.businessStart.Timestamp
			}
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
	if r.businessStart.LogSeq > uint64(boundary) {
		return events, nil
	}
	persisted := r.messages[turnID]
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

func (r *RunnerLogReader) materialized(entries []sessions.Entry) ([]sessions.Entry, error) {
	entries = sessions.CloneEntries(entries)
	if err := sessions.MaterializeRootEntriesAt(r.Workspace, r.SessionID, entries); err != nil {
		return nil, err
	}
	return entries, nil
}
