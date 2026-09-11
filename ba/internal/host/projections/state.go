package projections

import (
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"time"
)

var PauseToolNames = map[string]struct{}{"AskUserQuestion": {}, "ExitPlanMode": {}}

type TurnState struct {
	TurnID               string
	LoopID               string
	Role                 TurnRole
	Model                *string
	StartedAt            time.Time
	StartedAtHasZone     bool
	ContextWindow        int
	Blocks               []ContentBlock
	ToolCalls            []ToolCallProjection
	Usage                map[string]any
	ResponseDone         bool
	FirstTokenMS         *int
	StreamDurationMS     *int
	FirstTokenDeliveryMS *float64
	// ModelStartedAt / ModelDurationMS are the real provider-request timing.
	// They are filled only from llm:*:done payloads; when absent they stay nil
	// instead of impersonating the loop's UI lifecycle (#2581 A1/I1).
	ModelStartedAt       *string
	ModelDurationMS      *int
	MemoryRefs           []MemoryRef
	ParentForkToolCallID *string
}

func NewTurnState(turnID, loopID string, model *string, contextWindow int, refs []MemoryRef, startedAt time.Time) *TurnState {
	if startedAt.IsZero() {
		return NewTurnStateWithAwareness(turnID, loopID, model, contextWindow, refs, startedAt, false)
	}
	return NewTurnStateWithAwareness(turnID, loopID, model, contextWindow, refs, startedAt, startedAt.Location() != time.Local)
}

func NewTurnStateWithAwareness(turnID, loopID string, model *string, contextWindow int, refs []MemoryRef, startedAt time.Time, hasZone bool) *TurnState {
	if startedAt.IsZero() {
		startedAt = time.Now()
	}
	return &TurnState{TurnID: turnID, LoopID: loopID, Role: RoleAssistant, Model: model, StartedAt: startedAt, StartedAtHasZone: hasZone, ContextWindow: contextWindow, Blocks: []ContentBlock{}, ToolCalls: []ToolCallProjection{}, MemoryRefs: refs}
}

// ParseStartedAt preserves whether the source timestamp carried an offset.
func ParseStartedAt(value string) (time.Time, bool, error) {
	if t, err := time.Parse("2006-01-02T15:04:05.999999999-07:00", value); err == nil {
		return t, true, nil
	}
	t, err := time.Parse("2006-01-02T15:04:05.999999999", value)
	return t, false, err
}

func (s *TurnState) Snapshot(sequence int, status TurnStatus, finishedAt time.Time) (TurnProjection, error) {
	if err := ValidateTurnStatus(status); err != nil {
		return TurnProjection{}, err
	}
	// The model span is only the persisted provider-request timing.  Python
	// never derives it from the turn's UI lifecycle (finished_at), so a turn
	// without a real payload keeps duration_ms = null; finishedAt stays in the
	// signature for callers that pass the loop lifecycle time.
	blocks := append([]ContentBlock{}, s.Blocks...)
	tools := append([]ToolCallProjection{}, s.ToolCalls...)
	for i := range tools {
		status := tools[i].Status
		if status == "" {
			status = ToolPending
			tools[i].Status = status
		}
		if err := ValidateToolCallStatus(status); err != nil {
			return TurnProjection{}, err
		}
	}
	var refs []MemoryRef
	if s.MemoryRefs != nil {
		refs = append([]MemoryRef{}, s.MemoryRefs...)
	}
	// The real provider-request start wins when a payload supplied one; the
	// loop:turn timestamp is only the legacy fallback.
	started := s.StartedAt.Truncate(time.Microsecond).Format("2006-01-02T15:04:05.000000")
	if s.StartedAtHasZone {
		started = s.StartedAt.Truncate(time.Microsecond).Format("2006-01-02T15:04:05.000000-07:00")
	}
	if s.StartedAt.Truncate(time.Microsecond).Nanosecond() == 0 {
		if s.StartedAtHasZone {
			started = s.StartedAt.Format("2006-01-02T15:04:05-07:00")
		} else {
			started = s.StartedAt.Format("2006-01-02T15:04:05")
		}
	}
	if s.ModelStartedAt != nil && *s.ModelStartedAt != "" {
		started = *s.ModelStartedAt
	}
	return TurnProjection{ID: s.TurnID, Sequence: sequence, TurnID: s.TurnID, LoopID: s.LoopID, Kind: KindMessage, Role: s.Role, Status: status, Blocks: blocks, ToolCalls: tools, Model: s.Model, Usage: cloneMap(s.Usage), DurationMS: s.ModelDurationMS, FirstTokenMS: s.FirstTokenMS, StreamDurationMS: s.StreamDurationMS, FirstTokenDeliveryMS: s.FirstTokenDeliveryMS, StartedAt: timePtr(started), ContextWindow: s.ContextWindow, MemoryRefs: refs, ParentForkToolCallID: s.ParentForkToolCallID}, nil
}

func (s *TurnState) Finalize(sequence int, status TurnStatus, finishedAt time.Time) (TurnProjection, error) {
	if err := ValidateTurnStatus(status); err != nil {
		return TurnProjection{}, err
	}
	projection, err := s.Snapshot(sequence, status, finishedAt)
	if err != nil {
		return TurnProjection{}, err
	}
	if status == StatusCompleted || status == StatusPaused || status == StatusFailed || status == StatusInterrupted {
		s.ResponseDone = true
	}
	return projection, nil
}

func ValidateTurnStatus(v TurnStatus) error {
	switch v {
	case StatusStreaming, StatusCompleted, StatusPaused, StatusFailed, StatusInterrupted:
		return nil
	}
	return fmt.Errorf("unknown turn status %q", v)
}
func ValidateToolCallStatus(v ToolCallStatus) error {
	switch v {
	case ToolPending, ToolDone, ToolError, ToolCancelled, ToolAwaitingAnswer:
		return nil
	}
	return fmt.Errorf("unknown tool call status %q", v)
}
func ValidateContextAction(v ContextAction) error {
	switch v {
	case ContextPublished, ContextRetained, ContextRemoved:
		return nil
	}
	return fmt.Errorf("unknown context action %q", v)
}

func ToolStatusFromResult(result any) ToolCallStatus {
	text := extractText(result)
	if strings.Contains(text, `"Cancelled by user"`) {
		return ToolCancelled
	}
	var parsed map[string]any
	if json.Unmarshal([]byte(text), &parsed) != nil {
		return ToolDone
	}
	if truthy(parsed["error"]) {
		return ToolError
	}
	if nested, ok := parsed["result"].(map[string]any); ok {
		if truthy(nested["error"]) {
			return ToolError
		}
	}
	return ToolDone
}

func truthy(v any) bool {
	switch x := v.(type) {
	case nil:
		return false
	case bool:
		return x
	case string:
		return x != ""
	case float64:
		return x != 0
	case []any:
		return len(x) != 0
	case map[string]any:
		return len(x) != 0
	default:
		return true
	}
}

func extractText(v any) string {
	switch x := v.(type) {
	case string:
		return x
	case []any:
		var b strings.Builder
		for _, item := range x {
			m, ok := item.(map[string]any)
			if !ok {
				rv := reflect.ValueOf(item)
				if rv.IsValid() && rv.Kind() == reflect.Map {
					m = map[string]any{}
					it := rv.MapRange()
					for it.Next() {
						m[fmt.Sprint(it.Key().Interface())] = it.Value().Interface()
					}
					ok = true
				}
			}
			if ok && fmt.Sprint(m["type"]) == "text" {
				if text, ok := m["text"]; ok && text != nil {
					b.WriteString(fmt.Sprint(text))
				}
				b.WriteByte('\n')
			}
		}
		return strings.TrimSuffix(b.String(), "\n")
	default:
		rv := reflect.ValueOf(v)
		if rv.IsValid() && (rv.Kind() == reflect.Slice || rv.Kind() == reflect.Array) {
			var b strings.Builder
			for i := 0; i < rv.Len(); i++ {
				item := rv.Index(i).Interface()
				m, ok := item.(map[string]any)
				if !ok && rv.Index(i).Kind() == reflect.Map {
					m = make(map[string]any)
					it := rv.Index(i).MapRange()
					for it.Next() {
						m[fmt.Sprint(it.Key().Interface())] = it.Value().Interface()
					}
					ok = true
				}
				if ok && fmt.Sprint(m["type"]) == "text" {
					if text, ok := m["text"]; ok && text != nil {
						b.WriteString(fmt.Sprint(text))
					}
					b.WriteByte('\n')
				}
			}
			return strings.TrimSuffix(b.String(), "\n")
		}
		return fmt.Sprint(v)
	}
}
func cloneMap(v map[string]any) map[string]any {
	if v == nil {
		return nil
	}
	out := make(map[string]any, len(v))
	for k, x := range v {
		out[k] = x
	}
	return out
}
func timePtr(v string) *string { return &v }

var ErrInvalidState = errors.New("invalid projection state")
