package projections

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync/atomic"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

// BuilderOptions configures a ProjectionBuilder.  All callbacks are optional;
// defaults are deterministic within one builder and safe for nil payloads.
type BuilderOptions struct {
	DisplayNameResolver func(string) string
	SequenceProvider    func() int
	Clock               func() time.Time
}

// MemoryInjectPending is the in-memory counterpart of the memory:inject:done
// history annotation.  It is consumed only by the matching loop turn id when
// one is supplied; this prevents a pre-search turn from stealing the refs.
type MemoryInjectPending struct {
	TurnID string
	Refs   []MemoryRef
}

// ProjectionBuilder owns the dependencies shared by history reducers.
type ProjectionBuilder struct {
	LoopDescriptions    map[string]string
	displayNameResolver func(string) string
	sequenceProvider    func() int
	defaultSequence     *int
	clock               func() time.Time
	syntheticCounter    uint64
	compactionTracker   *CompactionTracker
}

// NewBuilder constructs a reducer from options.
func NewBuilder(options BuilderOptions) *ProjectionBuilder {
	sequence := 0
	sequenceProvider := options.SequenceProvider
	var defaultSequence *int
	if sequenceProvider == nil {
		defaultSequence = &sequence
		sequenceProvider = func() int {
			sequence++
			return sequence
		}
	}
	displayName := options.DisplayNameResolver
	if displayName == nil {
		displayName = func(name string) string { return name }
	}
	clock := options.Clock
	if clock == nil {
		clock = time.Now
	}
	return &ProjectionBuilder{
		LoopDescriptions:    make(map[string]string),
		displayNameResolver: displayName,
		sequenceProvider:    sequenceProvider,
		defaultSequence:     defaultSequence,
		clock:               clock,
		compactionTracker:   NewCompactionTracker(),
	}
}

// NewProjectionBuilder retains the constructor shape used by the Python
// adapter and the earlier Go rewrite prototype.
func NewProjectionBuilder(displayNameResolver func(string) string, sequenceProvider func() int) *ProjectionBuilder {
	return NewBuilder(BuilderOptions{
		DisplayNameResolver: displayNameResolver,
		SequenceProvider:    sequenceProvider,
	})
}

func (b *ProjectionBuilder) projectCompaction(event Event) (*TurnProjection, error) {
	loopID := stringOrDefault(event.Payload["loop_name"], "root")
	if event.Timestamp.IsZero() && event.Payload["durable"] != true {
		event.Timestamp = b.clock()
	}
	compactionID, valid := event.Payload["compaction_id"].(string)
	if !valid || compactionID == "" {
		return nil, nil
	}
	if b.compactionTracker == nil {
		b.compactionTracker = NewCompactionTracker()
	}
	var turn *TurnProjection
	var err error
	sequence := 0
	if event.Payload["durable"] == true {
		sequence = b.compactionTracker.sequences[compactionID]
	}
	if sequence == 0 {
		sequence = b.nextSequence()
	}
	if event.Type == "compaction:start" {
		b.compactionTracker.sequences[compactionID] = sequence
	}
	if event.TimestampHasZone != nil {
		turn, err = b.compactionTracker.ProjectWithAwareness(
			event.Type, loopID, event.Timestamp, *event.TimestampHasZone,
			event.Payload, sequence,
		)
	} else {
		turn, err = b.compactionTracker.Project(
			event.Type, loopID, event.Timestamp,
			event.Payload, sequence,
		)
	}
	if event.Type == "compaction:end" || event.Type == "compaction:error" || event.Type == "compaction:abort" {
		delete(b.compactionTracker.sequences, compactionID)
	}
	if err != nil || turn == nil {
		return nil, err
	}
	return turn, nil
}

func (b *ProjectionBuilder) answerMarker(id, loopID, toolID string, answer map[string]any, clientID *string, event Event) TurnProjection {
	marker := HistoryMarker(id, b.nextSequence(), loopID, ContentAskUserAnswer, answer, stringPointerOrNil(toolID))
	marker.ClientRequestID = clientID
	if timestamp := asString(event.Payload["timestamp"]); timestamp != "" {
		marker.StartedAt = &timestamp
	} else if !event.Timestamp.IsZero() {
		started := event.Timestamp.Format("2006-01-02T15:04:05.000000-07:00")
		marker.StartedAt = &started
	}
	return marker
}

func stringPointerOrNil(value string) *string {
	if value == "" {
		return nil
	}
	return &value
}

func runStatusIsKnown(value string) bool {
	switch value {
	case "completed", "failed", "cancelled", "paused", "incomplete":
		return true
	}
	return false
}

func runTimingFromAnnotation(annotation, data map[string]any) (RunTiming, string, bool) {
	runID := asString(data["run_id"])
	scope := asString(data["scope"])
	if runID == "" || (scope != "chat" && scope != "subagent") {
		return RunTiming{}, "", false
	}
	status := "incomplete"
	if raw := stringOrDefault(data["status"], "completed"); runStatusIsKnown(raw) {
		status = raw
	}
	var startedAt *string
	if value, ok := data["started_at"].(string); ok && value != "" {
		startedAt = &value
	}
	return RunTiming{
		RunID:      runID,
		Scope:      scope,
		LoopID:     firstNonEmpty(asString(annotation["loop_name"]), asString(data["loop_id"]), "root"),
		StartedAt:  startedAt,
		DurationMS: roundedNonNegativeIntPtr(data["duration_ms"]),
		Status:     status,
	}, asString(data["parent_fork_tool_call_id"]), true
}

func upsertSubagentRun(runs []RunTiming, run RunTiming) []RunTiming {
	for i := range runs {
		if runs[i].RunID == run.RunID {
			runs[i] = run
			return runs
		}
	}
	return append(runs, run)
}

func (b *ProjectionBuilder) modeChangeContent(from, to any) map[string]string {
	content := make(map[string]string, 2)
	if from != nil && asString(from) != "" {
		content["from"] = asString(from)
	}
	if to != nil && asString(to) != "" {
		content["to"] = asString(to)
	}
	return content
}

func (b *ProjectionBuilder) workspaceChangeNotification(loopID string, change map[string]any, turnID string) TurnProjection {
	source := asString(change["source"])
	projectName := strings.TrimSpace(asString(change["project_name"]))
	oldPath := strings.TrimSpace(asString(change["from"]))
	newPath := strings.TrimSpace(asString(change["to"]))
	filesCopied := 0
	if value, ok := integerValue(change["files_copied"]); ok {
		filesCopied = value
	}
	title := "工作目录已切换"
	detail := fmt.Sprintf("工作目录已从 %s 切换到 %s。后续工作将在新目录进行。", oldPath, newPath)
	if source == "cli:blade" && projectName != "" {
		title = fmt.Sprintf("项目「%s」已创建", projectName)
		copyNote := "已原地使用当前文件夹。"
		if filesCopied != 0 {
			copyNote = fmt.Sprintf("已复制 %d 项当前文件。", filesCopied)
		}
		detail = fmt.Sprintf("%s 后续工作将在 %s 进行。", copyNote, newPath)
	}
	return BuildSystemNotificationTurn(
		b.nextSequence(), turnID, loopID, "workspace_change", "done", title,
		stringPointerOrNil(detail), cloneMapDeep(change),
	)
}

func valueOrStringPointer(value any) any {
	if value == nil {
		return nil
	}
	if text, ok := value.(string); ok {
		if text == "" {
			return nil
		}
		return text
	}
	return asString(value)
}

func (b *ProjectionBuilder) nextSequence() int {
	if b == nil || b.sequenceProvider == nil {
		return 0
	}
	return b.sequenceProvider()
}

func (b *ProjectionBuilder) nextTurnID(prefix string) string {
	if b == nil {
		return prefix + ":0"
	}
	n := atomic.AddUint64(&b.syntheticCounter, 1)
	var random [8]byte
	if _, err := rand.Read(random[:]); err != nil {
		return fmt.Sprintf("%s:%d", prefix, n)
	}
	return fmt.Sprintf("%s:%d:%s", prefix, n, hex.EncodeToString(random[:]))
}

// HistoryInput contains a preselected branch and its complete source history.
type HistoryInput struct {
	Entries, AllEntries, Annotations []map[string]any
	RunControls                      []map[string]any
	BranchSelected                   bool
	SequenceOffset                   int
	ActiveQuestions                  []sessions.PendingQuestion
}

func (b *ProjectionBuilder) ProjectHistory(input HistoryInput) ([]TurnProjection, error) {
	reducer, err := b.NewHistoryReducer(input)
	if err != nil {
		return nil, err
	}
	return reducer.Turns(), nil
}

var ErrHistorySequenceOffset = errors.New("custom history sequence provider cannot start at an offset")

// SelectedEntries includes the active root branch and its associated child records.
func (input HistoryInput) SelectedEntries() []map[string]any {
	all := input.AllEntries
	if len(all) == 0 {
		all = input.Entries
	}
	return mergeChildContinuations(input.Entries, all, input.BranchSelected)
}

// NewHistoryReducer builds the shared durable reducer from the selected snapshot.
func (b *ProjectionBuilder) NewHistoryReducer(input HistoryInput) (*HistoryReducer, error) {
	if input.SequenceOffset != 0 {
		if b.defaultSequence == nil {
			return nil, ErrHistorySequenceOffset
		}
		*b.defaultSequence = input.SequenceOffset
	}
	annotations := input.Annotations
	if len(annotations) == 0 {
		all := input.AllEntries
		if len(all) == 0 {
			all = input.Entries
		}
		annotations = detachedAnnotations(all)
	}
	reducer := NewHistoryReducer(b)
	// A selected page can start after run_start or end before run_end.
	controls := input.RunControls
	if controls == nil {
		controls = input.AllEntries
	}
	for _, entry := range controls {
		reducer.readChatRun(entry)
	}
	if err := reducer.appendEntries(input.SelectedEntries(), annotations, len(controls) == 0); err != nil {
		return nil, err
	}
	reducer.ReconcileQuestions(input.ActiveQuestions)
	return reducer, nil
}

func clearPendingAskUserPause(projections []TurnProjection, loopID, toolCallID string) {
	if toolCallID == "" {
		return
	}
	for index := len(projections) - 1; index >= 0; index-- {
		turn := &projections[index]
		if loopID != "" && turn.LoopID != loopID {
			continue
		}
		for _, call := range turn.ToolCalls {
			if call.ID != toolCallID {
				continue
			}
			if call.Status == ToolPending || call.Status == ToolAwaitingAnswer || call.Status == "" {
				ClearAskUserPause(turn, toolCallID)
			}
			return
		}
	}
}

func clearAnsweredChildPause(projections []TurnProjection, loopID, toolCallID string, pausePayload map[string]any, displayNameResolver func(string) string) {
	if toolCallID == "" {
		return
	}
	for index := len(projections) - 1; index >= 0; index-- {
		turn := &projections[index]
		if loopID != "" && turn.LoopID != loopID {
			continue
		}
		callIndex := -1
		for i := range turn.ToolCalls {
			if turn.ToolCalls[i].ID == toolCallID {
				callIndex = i
				break
			}
		}
		if callIndex < 0 {
			continue
		}
		call := &turn.ToolCalls[callIndex]
		if call.Status == ToolPending || call.Status == ToolAwaitingAnswer || call.Status == "" {
			if call.Result == nil && !hasToolResultBlock(turn, toolCallID) {
				pauseData, resolvedLoop, _, description := NormalizeChildPause(pausePayload, loopID)
				ApplyChildPauseToChild(turn, pauseData, resolvedLoop, toolCallID, description, displayNameResolver)
			}
			ClearAskUserPause(turn, toolCallID)
		}
		return
	}
}

func hasToolResultBlock(turn *TurnProjection, toolCallID string) bool {
	if turn == nil || toolCallID == "" {
		return false
	}
	for _, block := range turn.Blocks {
		if block.Type == ContentToolResult && block.ToolCallID != nil && *block.ToolCallID == toolCallID {
			return true
		}
	}
	return false
}

func detachedAnnotations(entries []map[string]any) []map[string]any {
	result := make([]map[string]any, 0)
	for _, entry := range entries {
		kind := stringOrDefault(entry["kind"], "")
		if kind == "turn_timing" || kind == "post_chat_followup" || kind == "run_timing" || kind == "turn_error" {
			result = append(result, cloneMapDeep(entry))
		}
	}
	return result
}

func mergeChildContinuations(primary, all []map[string]any, branchSelected ...bool) []map[string]any {
	if len(all) == 0 {
		return primary
	}
	strictBranch := len(branchSelected) > 0 && branchSelected[0]
	childLoops := make(map[string]struct{})
	associatedLoops := make(map[string]struct{})
	primaryIDs := make(map[string]struct{})
	primaryWithoutIDs := make(map[string]struct{})
	rootForkCalls := make(map[string]struct{})
	pausedChildLoops := make(map[string]struct{})
	entryByID := make(map[string]map[string]any, len(all))
	for _, entry := range all {
		if id := asString(entry["id"]); id != "" {
			entryByID[id] = entry
		}
	}
	for _, entry := range primary {
		id := asString(entry["id"])
		if id != "" {
			primaryIDs[id] = struct{}{}
		} else if encoded, err := json.Marshal(entry); err == nil {
			primaryWithoutIDs[string(encoded)] = struct{}{}
		}
		loop := stringOrDefault(entry["loop_name"], "root")
		if loop != "root" {
			childLoops[loop] = struct{}{}
			associatedLoops[loop] = struct{}{}
		}
		if loop == "root" {
			for _, call := range historyToolCalls(entry) {
				if callID := asString(call["id"]); callID != "" {
					rootForkCalls[callID] = struct{}{}
				}
			}
		}
		if childLoop, parentFork := childPauseAssociation(entry); childLoop != "" {
			pausedChildLoops[childLoop] = struct{}{}
			associatedLoops[childLoop] = struct{}{}
			if parentFork != "" {
				rootForkCalls[parentFork] = struct{}{}
			}
		}
	}
	if len(childLoops) == 0 {
		for _, entry := range all {
			if id := asString(entry["id"]); id != "" {
				if _, exists := primaryIDs[id]; exists {
					continue
				}
			}
			loop := stringOrDefault(entry["loop_name"], "root")
			if loop != "root" {
				associated := !strictBranch
				if strictBranch {
					_, paused := pausedChildLoops[loop]
					associated = paused || childEntryAttachedToRoot(entry, entryByID, primaryIDs, rootForkCalls)
				}
				if associated {
					childLoops[loop] = struct{}{}
					associatedLoops[loop] = struct{}{}
				}
			}
		}
	}
	included := make(map[string]struct{}, len(primaryIDs))
	for id := range primaryIDs {
		included[id] = struct{}{}
	}
	merged := make([]map[string]any, 0, len(all))
	for _, entry := range all {
		id := asString(entry["id"])
		parent := asString(entry["parent_id"])
		loop := stringOrDefault(entry["loop_name"], "root")
		_, isPrimary := primaryIDs[id]
		if id == "" {
			if encoded, err := json.Marshal(entry); err == nil {
				_, isPrimary = primaryWithoutIDs[string(encoded)]
			}
		}
		_, child := childLoops[loop]
		_, parentIncluded := included[parent]
		rootlessChild := child && parent == ""
		_, associated := associatedLoops[loop]
		if !isPrimary && !(child && (parentIncluded || (rootlessChild && associated))) &&
			!associatedRuntimeRecord(entry, primaryIDs, rootForkCalls) {
			continue
		}
		merged = append(merged, entry)
		if id != "" {
			included[id] = struct{}{}
		}
	}
	return merged
}

func associatedRuntimeRecord(entry map[string]any, primaryIDs, rootForkCalls map[string]struct{}) bool {
	kind := asString(entry["kind"])
	var parentTip, parentCall string
	switch kind {
	case "loop_started":
		spec := mapValue(entry["loop_spec"])
		parentTip, parentCall = asString(spec["parent_tip"]), asString(spec["parent_tool_call_id"])
	case "loop_ended":
		parentTip, parentCall = asString(entry["parent_tip"]), asString(entry["parent_fork_tool_call_id"])
	case "child_pause":
		parentTip = asString(entry["parent_tip"])
		parentCall = asString(mapValue(entry["data"])["parent_fork_tool_call_id"])
	case "workflow_run_started", "workflow_run_ended", "workflow_step":
		parentTip = asString(entry["parent_tip"])
	default:
		return false
	}
	if _, ok := primaryIDs[parentTip]; parentTip != "" && ok {
		return true
	}
	_, ok := rootForkCalls[parentCall]
	return parentCall != "" && ok
}

func historyToolCalls(entry map[string]any) []map[string]any {
	message := mapValue(entry["message"])
	if message == nil {
		return nil
	}
	return mapSlice(message["tool_calls"])
}

func childPauseAssociation(entry map[string]any) (childLoop, parentFork string) {
	if stringOrDefault(entry["kind"], "") != "child_pause" {
		return "", ""
	}
	data := mapValue(entry["data"])
	if data == nil {
		return "", ""
	}
	parentFork = asString(data["parent_fork_tool_call_id"])
	payload := mapValue(data["pause_tool_data"])
	if payload == nil {
		payload = data
	}
	childLoop = asString(data["child_loop_name"])
	if childLoop == "" {
		childLoop = asString(payload["child_loop_name"])
	}
	if childLoop == "" {
		source := mapValue(payload["source_loop"])
		if source == nil {
			source = mapValue(data["source_loop"])
		}
		childLoop = asString(source["name"])
	}
	return childLoop, parentFork
}

func childEntryParentForkID(entry map[string]any) string {
	if value := asString(entry["_parent_fork_tool_call_id"]); value != "" {
		return value
	}
	message := mapValue(entry["message"])
	if message == nil {
		return ""
	}
	if value := asString(message["_parent_fork_tool_call_id"]); value != "" {
		return value
	}
	return asString(message["parent_fork_tool_call_id"])
}

func childEntryAttachedToRoot(entry map[string]any, byID map[string]map[string]any, primaryIDs map[string]struct{}, rootForkCalls map[string]struct{}) bool {
	if fork := childEntryParentForkID(entry); fork != "" {
		if _, ok := rootForkCalls[fork]; ok {
			return true
		}
	}
	current := asString(entry["parent_id"])
	visited := map[string]struct{}{}
	for current != "" {
		if _, ok := primaryIDs[current]; ok {
			return true
		}
		if _, seen := visited[current]; seen {
			break
		}
		visited[current] = struct{}{}
		parent := byID[current]
		if parent == nil {
			break
		}
		if fork := childEntryParentForkID(parent); fork != "" {
			if _, ok := rootForkCalls[fork]; ok {
				return true
			}
		}
		current = asString(parent["parent_id"])
	}
	return false
}

func MergeHistoryEntries(entries []map[string]any) []map[string]any {
	return mergeChildContinuations(entries, entries)
}

func cloneMemoryRefs(refs []MemoryRef) []MemoryRef {
	if refs == nil {
		return nil
	}
	result := make([]MemoryRef, len(refs))
	copy(result, refs)
	for i := range result {
		if refs[i].SkillName != nil {
			v := *refs[i].SkillName
			result[i].SkillName = &v
		}
	}
	return result
}

func memoryRefsFromAny(value any) []MemoryRef {
	items := anySlice(value)
	if items == nil {
		return nil
	}
	refs := make([]MemoryRef, 0, len(items))
	for _, item := range items {
		m := mapValue(item)
		if m == nil {
			continue
		}
		id, ok := integerValue(m["id"])
		if !ok {
			continue
		}
		refs = append(refs, MemoryRef{ID: id, ContentPreview: asString(m["content_preview"]), SkillName: optionalStringValue(m["skill_name"])})
	}
	return refs
}

func stringOrDefault(value any, fallback string) string {
	if value == nil {
		return fallback
	}
	if text := asString(value); text != "" {
		return text
	}
	return fallback
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return ""
}

func applyToolEvidence(calls []ToolCallProjection, id string, evidence any, status ToolCallStatus) {
	for i := range calls {
		if calls[i].ID == id {
			// Evidence is filtered by the runner; completed nested calls survive an enclosing error.
			if (status == ToolDone || status == ToolError) && (calls[i].Status == ToolDone || calls[i].Status == ToolError) {
				calls[i].Evidence = evidence
			}
			return
		}
	}
}

func integerValue(value any) (int, bool) {
	n, ok := numberFloat(value)
	if !ok || n != float64(int(n)) {
		return 0, false
	}
	return int(n), true
}
