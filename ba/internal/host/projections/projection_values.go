package projections

import (
	"fmt"
	"reflect"
	"strings"
	"time"
)

// ParseStartedAt preserves whether the source timestamp carried an offset.
func ParseStartedAt(value string) (time.Time, bool, error) {
	if t, err := time.Parse("2006-01-02T15:04:05.999999999-07:00", value); err == nil {
		return t, true, nil
	}
	t, err := time.Parse("2006-01-02T15:04:05.999999999", value)
	return t, false, err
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
	return ToolDone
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
