package projections

// Compaction projection helpers.  The Python projection keeps compaction
// events as a separate system turn and remembers a failed/fallback compaction
// so that the following `compaction:end` cannot silently turn it into success.

import (
	"encoding/json"
	"fmt"
	"math"
	"reflect"
	"strconv"
	"strings"
	"time"
)

const (
	compactionOpenTag  = "<compaction-summary>"
	compactionCloseTag = "</compaction-summary>"
)

// CompactionTurnOptions is the normalized input accepted by
// BuildCompactionTurn.  The `any` fields intentionally accept values decoded
// from either encoding/json (float64/json.Number) or a fixture map.
type CompactionTurnOptions struct {
	Sequence     int
	CompactionID string
	LoopID       string
	Status       TurnStatus
	Timestamp    *time.Time
	// TimestampHasZone carries the distinction Python makes between a naive
	// datetime (``datetime.now().isoformat()`` has no suffix) and an aware
	// datetime.  A nil value derives the distinction from the Go location,
	// while a non-nil value lets transport adapters preserve it explicitly.
	TimestampHasZone  *bool
	Content           any
	ArchivedFiles     any
	ArchivedToolCalls any
	ArchivedCount     any
	TokensBefore      any
	TokensAfter       any
	SavedRatio        any
	Trigger           any
	FailureReason     any
	FallbackApplied   any
	// StartedAt / DurationMS are the real compaction span when the caller has
	// one.  A missing duration stays nil; a missing started_at falls back to
	// the event timestamp (live) or stays nil (history).
	StartedAt  any
	DurationMS any
}

// CompactionTurnID is the public identity convention used by the Python
// projection (`compaction:<id>`), independent from the history entry id.
func CompactionTurnID(compactionID string) string { return "compaction:" + compactionID }

// CompactionSummaryFull removes at most one pair of compaction tags, normalizes
// line endings, trims surrounding whitespace, and preserves internal newlines.
// A nil result means the source was empty under Python's `content or ""`
// semantics.
func CompactionSummaryFull(content any) *string {
	text := pythonStringOrEmpty(content)
	if text == "" {
		return nil
	}
	text = strings.Replace(text, compactionOpenTag, "", 1)
	text = strings.Replace(text, compactionCloseTag, "", 1)
	text = strings.ReplaceAll(strings.ReplaceAll(text, "\r\n", "\n"), "\r", "\n")
	text = strings.TrimSpace(text)
	if text == "" {
		return nil
	}
	return &text
}

// CompactionSummaryPreview returns a single-line, at-most-limit rune preview.
// Rune slicing is deliberate: Python slices Unicode code points, while Go
// string slicing would split a multi-byte character.
func CompactionSummaryPreview(content any, limit int) *string {
	full := CompactionSummaryFull(content)
	if full == nil {
		return nil
	}
	lines := strings.Split(*full, "\n")
	clean := make([]string, 0, len(lines))
	for _, line := range lines {
		line = strings.TrimSpace(line)
		if line != "" {
			clean = append(clean, line)
		}
	}
	if len(clean) == 0 {
		return nil
	}
	preview := strings.Join(clean, " ")
	runes := []rune(preview)
	// Match Python's `preview[:limit]` exactly, including its (mostly
	// defensive) negative-limit behavior. The production caller uses 200,
	// while keeping this helper faithful makes malformed fixtures predictable.
	if limit >= 0 {
		if len(runes) > limit {
			runes = runes[:limit]
		}
	} else if end := len(runes) + limit; end < len(runes) {
		if end < 0 {
			end = 0
		}
		runes = runes[:end]
	}
	value := string(runes)
	return &value
}

// CompactionFailureReason accepts the aliases emitted by old and current
// compaction code. Only non-empty strings are exposed to the UI.
func CompactionFailureReason(data map[string]any) *string {
	for _, key := range []string{"failure_reason", "fallback_reason", "reason"} {
		if value, ok := data[key].(string); ok && value != "" {
			return &value
		}
	}
	return nil
}

// BuildCompactionTurn builds the system turn for one compaction event.
func BuildCompactionTurn(options CompactionTurnOptions) (TurnProjection, error) {
	if options.CompactionID == "" {
		return TurnProjection{}, fmt.Errorf("compaction id is required")
	}
	if options.LoopID == "" {
		options.LoopID = "root"
	}
	if err := ValidateTurnStatus(options.Status); err != nil {
		return TurnProjection{}, err
	}

	before, beforeOK := asInt(options.TokensBefore)
	after, afterOK := asInt(options.TokensAfter)
	var ratio *float64
	if beforeOK && before > 0 && afterOK {
		value := 1 - float64(after)/float64(before)
		ratio = &value
	} else if value, ok := asFloat(options.SavedRatio); ok {
		ratio = &value
	}

	// Keep the source list length separate from the filtered wire list. Python
	// derives archived_count from the original list (even when malformed
	// members are omitted from archived_files), so using len(files) would make
	// the count drift on partially corrupt history.
	files, filesIsList, filesSourceCount := objectList(options.ArchivedFiles)
	toolCalls, _, _ := objectList(options.ArchivedToolCalls)
	count, countOK := asInt(options.ArchivedCount)
	if !countOK && filesIsList {
		count = filesSourceCount
		countOK = true
	}
	trigger, _ := asTrigger(options.Trigger)
	failure := ""
	switch value := options.FailureReason.(type) {
	case string:
		failure = value
	case *string:
		if value != nil {
			failure = *value
		}
	}
	fallback, fallbackOK := options.FallbackApplied.(bool)

	// Compaction is its own span, not a model request.  Prefer the real
	// started_at over the event timestamp, and keep duration_ms null when the
	// record has no measurement (#2581 A2/I8).
	startedAt := compactionTimestamp(options.Timestamp, options.TimestampHasZone)
	if value, ok := options.StartedAt.(string); ok && value != "" {
		real := value
		startedAt = &real
	}
	durationMS := (*int)(nil)
	if value, ok := asInt(options.DurationMS); ok {
		durationMS = &value
	}

	turn := TurnProjection{
		ID:                CompactionTurnID(options.CompactionID),
		Sequence:          options.Sequence,
		TurnID:            CompactionTurnID(options.CompactionID),
		LoopID:            options.LoopID,
		Kind:              KindCompaction,
		Role:              RoleSystem,
		Status:            options.Status,
		Blocks:            []ContentBlock{},
		ToolCalls:         []ToolCallProjection{},
		Model:             nil,
		Usage:             nil,
		DurationMS:        durationMS,
		StartedAt:         startedAt,
		CompactionID:      compactionStringPtr(options.CompactionID),
		SummaryPreview:    CompactionSummaryPreview(options.Content, 200),
		SummaryFull:       CompactionSummaryFull(options.Content),
		TokensBefore:      intPtrIf(before, beforeOK),
		TokensAfter:       intPtrIf(after, afterOK),
		SavedRatio:        ratio,
		Trigger:           trigger,
		FailureReason:     stringPtrIf(failure, failure != ""),
		FallbackApplied:   boolPtrIf(fallback, fallbackOK),
		ArchivedCount:     intPtrIf(count, countOK),
		ArchivedFiles:     files,
		ArchivedToolCalls: toolCalls,
	}
	return turn, nil
}

func intPtrIf(value int, ok bool) *int {
	if !ok {
		return nil
	}
	return &value
}

func stringPtrIf(value string, ok bool) *string {
	if !ok {
		return nil
	}
	return &value
}

func boolPtrIf(value bool, ok bool) *bool {
	if !ok {
		return nil
	}
	return &value
}

func compactionStringPtr(value string) *string { return &value }

func compactionTimestamp(value *time.Time, hasZone *bool) *string {
	if value == nil {
		return nil
	}
	// datetime.isoformat() emits an explicit numeric offset (including
	// +00:00), unlike time.Time.Format(RFC3339Nano), which emits `Z` for UTC.
	base := value.Format("2006-01-02T15:04:05")
	if micros := value.Nanosecond() / 1000; micros != 0 {
		base += fmt.Sprintf(".%06d", micros)
	}
	aware := compactionHasExplicitZone(*value)
	if hasZone != nil {
		aware = *hasZone
	}
	if aware {
		_, offset := value.Zone()
		sign := "+"
		if offset < 0 {
			sign = "-"
			offset = -offset
		}
		base += fmt.Sprintf("%s%02d:%02d", sign, offset/3600, (offset%3600)/60)
	}
	return &base
}

func pythonStringOrEmpty(value any) string {
	if value == nil {
		return ""
	}
	switch x := value.(type) {
	case string:
		return x
	case bool:
		if !x {
			return ""
		}
		return "True"
	case json.Number:
		if x == "0" || x == "0.0" {
			return ""
		}
		return x.String()
	case float64:
		if x == 0 {
			return ""
		}
		if math.IsNaN(x) {
			return "nan"
		}
		if math.IsInf(x, 1) {
			return "inf"
		}
		if math.IsInf(x, -1) {
			return "-inf"
		}
		return strconv.FormatFloat(x, 'g', -1, 64)
	case float32:
		if x == 0 {
			return ""
		}
		if math.IsNaN(float64(x)) {
			return "nan"
		}
		if math.IsInf(float64(x), 1) {
			return "inf"
		}
		if math.IsInf(float64(x), -1) {
			return "-inf"
		}
		return strconv.FormatFloat(float64(x), 'g', -1, 32)
	}
	rv := reflect.ValueOf(value)
	if rv.IsValid() && (rv.Kind() == reflect.Slice || rv.Kind() == reflect.Array || rv.Kind() == reflect.Map) && rv.Len() == 0 {
		return ""
	}
	return fmt.Sprint(value)
}

func asInt(value any) (int, bool) {
	if value == nil {
		return 0, false
	}
	switch x := value.(type) {
	case bool:
		return 0, false
	case int:
		return x, true
	case int8:
		return int(x), true
	case int16:
		return int(x), true
	case int32:
		return int(x), true
	case int64:
		return int(x), int64(int(x)) == x
	case uint:
		if uint64(x) > uint64(^uint(0)>>1) {
			return 0, false
		}
		return int(x), true
	case uint8:
		return int(x), true
	case uint16:
		return int(x), true
	case uint32:
		if uint64(x) > uint64(^uint(0)>>1) {
			return 0, false
		}
		return int(x), true
	case uint64:
		if x > uint64(^uint(0)>>1) {
			return 0, false
		}
		return int(x), true
	case float32:
		if math.IsNaN(float64(x)) || math.IsInf(float64(x), 0) {
			return 0, false
		}
		return intFromFloat(float64(x))
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) {
			return 0, false
		}
		return intFromFloat(x)
	case json.Number:
		text := x.String()
		// Prefer exact integer parsing so large values do not silently round
		// through float64 before conversion.
		if i, err := strconv.ParseInt(text, 10, 64); err == nil {
			return intFromInt64(i)
		}
		if u, err := strconv.ParseUint(text, 10, 64); err == nil {
			if u > uint64(^uint(0)>>1) {
				return 0, false
			}
			return int(u), true
		}
		f, err := strconv.ParseFloat(text, 64)
		if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
			return 0, false
		}
		return intFromFloat(f)
	default:
		return 0, false
	}
}

func intFromInt64(value int64) (int, bool) {
	converted := int(value)
	return converted, int64(converted) == value
}

func intFromFloat(value float64) (int, bool) {
	if math.IsNaN(value) || math.IsInf(value, 0) {
		return 0, false
	}
	truncated := math.Trunc(value)
	// Compare the truncated value, because Python's int(float) truncates
	// toward zero.  On 64-bit platforms float64(maxInt) rounds up to 2^63,
	// so use the half-open [minInt, 2^63) range explicitly; a direct int
	// conversion of 2^63 would wrap to minInt.
	if strconv.IntSize == 64 {
		if truncated < -9223372036854775808.0 || truncated >= 9223372036854775808.0 {
			return 0, false
		}
	} else if truncated < -2147483648.0 || truncated > 2147483647.0 {
		return 0, false
	}
	converted := int(truncated)
	return converted, true
}

func asFloat(value any) (float64, bool) {
	if value == nil {
		return 0, false
	}
	switch x := value.(type) {
	case bool:
		return 0, false
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) {
			return 0, false
		}
		return x, true
	case float32:
		return float64(x), true
	case int:
		return float64(x), true
	case int8:
		return float64(x), true
	case int16:
		return float64(x), true
	case int32:
		return float64(x), true
	case int64:
		return float64(x), true
	case uint:
		return float64(x), true
	case uint8:
		return float64(x), true
	case uint16:
		return float64(x), true
	case uint32:
		return float64(x), true
	case uint64:
		return float64(x), true
	case json.Number:
		f, err := strconv.ParseFloat(x.String(), 64)
		if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
			return 0, false
		}
		return f, true
	default:
		return 0, false
	}
}

func asTrigger(value any) (*CompactionTrigger, bool) {
	s, ok := value.(string)
	if !ok {
		return nil, false
	}
	trigger := CompactionTrigger(s)
	if trigger != CompactionAuto && trigger != CompactionManual && trigger != CompactionForcedRetry {
		return nil, false
	}
	return &trigger, true
}

func objectList(value any) ([]map[string]any, bool, int) {
	if value == nil {
		return nil, false, 0
	}
	result := make([]map[string]any, 0)
	switch list := value.(type) {
	case []map[string]any:
		for _, item := range list {
			result = append(result, cloneObject(item))
		}
		return result, true, len(list)
	case []any:
		for _, item := range list {
			if object, ok := item.(map[string]any); ok {
				result = append(result, cloneObject(object))
			}
		}
		return result, true, len(list)
	default:
		return nil, false, 0
	}
}

func cloneObject(value map[string]any) map[string]any {
	if value == nil {
		return nil
	}
	result := make(map[string]any, len(value))
	for key, item := range value {
		result[key] = item
	}
	return result
}

// CompactionTracker owns the tiny amount of lifecycle state needed to project
// streaming compaction events. It is safe to use one tracker per session or
// per builder; callers provide the sequence number so it remains stateless
// with respect to the global event cursor.
type CompactionTracker struct {
	active    map[string]map[string]any
	failed    map[string]map[string]any
	sequences map[string]int
}

func NewCompactionTracker() *CompactionTracker {
	return &CompactionTracker{
		active:    make(map[string]map[string]any),
		failed:    make(map[string]map[string]any),
		sequences: make(map[string]int),
	}
}

// Project applies one `compaction:*` event. A nil result means the payload did
// not identify a compaction and should be ignored by the caller.
func (tracker *CompactionTracker) Project(eventType, loopID string, timestamp time.Time, payload map[string]any, sequence int) (*TurnProjection, error) {
	return tracker.project(eventType, loopID, timestamp, nil, payload, sequence)
}

// ProjectWithAwareness is the transport-facing variant of Project.  Event
// decoders that retain whether the original timestamp had a numeric offset
// should use it so UTC-aware and naive datetimes remain distinguishable.
func (tracker *CompactionTracker) ProjectWithAwareness(eventType, loopID string, timestamp time.Time, timestampHasZone bool, payload map[string]any, sequence int) (*TurnProjection, error) {
	return tracker.project(eventType, loopID, timestamp, &timestampHasZone, payload, sequence)
}

func (tracker *CompactionTracker) project(eventType, loopID string, timestamp time.Time, zoneOverride *bool, payload map[string]any, sequence int) (*TurnProjection, error) {
	if tracker == nil {
		return nil, fmt.Errorf("nil compaction tracker")
	}
	if payload == nil {
		return nil, nil
	}
	compactionID, ok := payload["compaction_id"].(string)
	if !ok || compactionID == "" {
		return nil, nil
	}
	current := cloneObject(tracker.active[compactionID])
	if current == nil {
		current = make(map[string]any)
	}
	for key, value := range payload {
		current[key] = value
	}
	current["loop_id"] = loopID

	status := StatusStreaming
	switch eventType {
	case "compaction:start":
		delete(tracker.failed, compactionID)
	case "compaction:end":
		status = StatusCompleted
		delete(tracker.active, compactionID)
	case "compaction:abort":
		status = StatusInterrupted
		delete(tracker.active, compactionID)
	case "compaction:error":
		status = StatusFailed
		delete(tracker.active, compactionID)
		tracker.failed[compactionID] = cloneObject(current)
	default:
		tracker.active[compactionID] = cloneObject(current)
	}

	if failed, exists := tracker.failed[compactionID]; exists && status != StatusFailed {
		merged := cloneObject(failed)
		for key, value := range current {
			merged[key] = value
		}
		current = merged
		status = StatusFailed
	}
	if status == StatusStreaming {
		tracker.active[compactionID] = cloneObject(current)
	}

	var timestampPtr *time.Time
	var timestampHasZone *bool
	if !timestamp.IsZero() {
		timestampPtr = &timestamp
		if zoneOverride != nil {
			timestampHasZone = zoneOverride
		}
	}
	turn, err := BuildCompactionTurn(CompactionTurnOptions{
		Sequence:          sequence,
		CompactionID:      compactionID,
		LoopID:            loopID,
		Status:            status,
		Timestamp:         timestampPtr,
		TimestampHasZone:  timestampHasZone,
		Content:           current["content"],
		ArchivedFiles:     current["archived_files"],
		ArchivedToolCalls: current["archived_tool_calls"],
		ArchivedCount:     current["archived_count"],
		TokensBefore:      current["tokens_before"],
		TokensAfter:       current["tokens_after"],
		SavedRatio:        current["saved_ratio"],
		Trigger:           current["trigger"],
		FailureReason:     CompactionFailureReason(current),
		FallbackApplied:   current["fallback_applied"],
		StartedAt:         current["started_at"],
		DurationMS:        current["duration_ms"],
	})
	if err != nil {
		return nil, err
	}
	return &turn, nil
}

// compactionHasExplicitZone is deliberately local to this helper so the
// special projection slice can build independently of the ordinary builder
// slice (which has its own similarly named adapter helper).
func compactionHasExplicitZone(value time.Time) bool {
	// Runtime events are created from Python's naive datetime.now(), which the
	// Go adapter represents with time.Local.  Treat that location as naive even
	// when the local zone happens to have a non-zero offset.  A caller parsing an
	// aware wire timestamp can override this with TimestampHasZone explicitly.
	return value.Location() != time.Local
}
