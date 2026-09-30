package projections

// System notification projection helpers. Notifications are ordinary
// system-role turns with a single system_notification block; keeping the
// constructor centralized prevents streaming/history shape drift.

import (
	"fmt"
	"strconv"
	"strings"
	"time"
)

// backgroundTaskStatus follows the SDK/Python projection contract.
func backgroundTaskStatus(payload map[string]any) string {
	tasks, ok := payload["tasks"].([]any)
	if !ok {
		// Go producers may retain the concrete map slice type.
		if typed, valid := payload["tasks"].([]map[string]any); valid {
			tasks = make([]any, len(typed))
			for i, task := range typed {
				tasks[i] = task
			}
		} else {
			return "done"
		}
	}
	for _, value := range tasks {
		task, ok := value.(map[string]any)
		if !ok {
			continue
		}
		status, _ := task["status"].(string)
		if status == "failed" || status == "cancelled" || status == "lost" {
			return "error"
		}
		if code, ok := numberFloat(task["exit_code"]); ok && code != 0 {
			return "error"
		}
	}
	return "done"
}

// BuildSystemNotificationTurn creates a completed notification turn. The
// status inside the block is the supplied lifecycle status; the enclosing turn
// is always completed, matching the Python projection contract.
func BuildSystemNotificationTurn(sequence int, turnID, loopID, notificationType, status, title string, detail *string, metadata map[string]any) TurnProjection {
	if loopID == "" {
		loopID = "root"
	}
	if metadata == nil {
		metadata = map[string]any{}
	}
	detailValue := optionalDetail(detail)
	return TurnProjection{
		ID:       turnID,
		Sequence: sequence,
		TurnID:   turnID,
		LoopID:   loopID,
		Kind:     KindMessage,
		Role:     RoleSystem,
		Status:   StatusCompleted,
		Blocks: []ContentBlock{{
			Type: ContentSystemNotification,
			Content: map[string]any{
				"notification_type": notificationType,
				"status":            status,
				"title":             title,
				"detail":            detailValue,
				"metadata":          metadata,
			},
		}},
		ToolCalls:  []ToolCallProjection{},
		Model:      nil,
		Usage:      nil,
		DurationMS: nil,
	}
}

// BuildSystemNotificationBlock is the block-only counterpart used when a
// notification is appended to an active assistant turn (for example agent:end).
func BuildSystemNotificationBlock(notificationType, status, title string, detail *string, metadata map[string]any) ContentBlock {
	if metadata == nil {
		metadata = map[string]any{}
	}
	detailValue := optionalDetail(detail)
	return ContentBlock{
		Type: ContentSystemNotification,
		Content: map[string]any{
			"notification_type": notificationType,
			"status":            status,
			"title":             title,
			"detail":            detailValue,
			"metadata":          metadata,
		},
	}
}

func optionalDetail(value *string) any {
	if value == nil {
		return nil
	}
	return *value
}

// BuildTimestampedNotificationTurn is a convenience for event adapters that
// use the event timestamp as started_at. It does not alter notification
// semantics; callers can omit it when timestamp is not part of their wire
// fixture.
func BuildTimestampedNotificationTurn(sequence int, turnID, loopID, notificationType, status, title string, detail *string, metadata map[string]any, timestamp *time.Time) TurnProjection {
	turn := BuildSystemNotificationTurn(sequence, turnID, loopID, notificationType, status, title, detail, metadata)
	if timestamp != nil {
		formatted := timestamp.Format("2006-01-02T15:04:05.000000-07:00")
		turn.StartedAt = &formatted
	}
	return turn
}

// specialNotification contains the lifecycle notifications that are emitted
// as standalone turns by the Python builder. It returns nil for events whose
// projection depends on an active assistant turn (agent:end and
// workspace:changed are handled by the builder proper).
func (b *ProjectionBuilder) specialNotification(eventType, loopID string, payload map[string]any) *TurnProjection {
	if b == nil {
		return nil
	}
	var turn TurnProjection
	switch eventType {
	case "agent:start":
		description := notificationOptionalString(payload["description"])
		if description != nil {
			b.LoopDescriptions[loopID] = *description
		}
		// Remember the child run so the matching agent:end can attach a real
		// RunTiming even though the end payload carries no run_id.
		if startedAt := notificationOptionalString(payload["started_at"]); startedAt != nil {
			runID := loopID
			if value := notificationOptionalString(payload["run_id"]); value != nil {
				runID = *value
			}
			b.activeSubagentRuns[loopID] = subagentRunStart{runID: runID, startedAt: *startedAt}
		}
		skillID := notificationOptionalString(payload["skill_id"])
		title := "agent"
		if description != nil {
			title = *description
		} else if skillID != nil {
			title = *skillID
		}
		metadata := map[string]any{
			"skill_id":                 skillIDValue(skillID),
			"description":              skillIDValue(description),
			"parent_fork_tool_call_id": skillIDValue(notificationOptionalString(payload["parent_fork_tool_call_id"])),
		}
		turnID := notificationString(payload["notification_id"])
		if turnID == "" {
			turnID = b.nextTurnID("agent:start")
		}
		turn = BuildSystemNotificationTurn(b.nextSequence(), turnID, loopID, eventType, "running", "Agent: "+title, notificationOptionalString(payload["prompt"]), metadata)
	case "bg:started":
		taskID := notificationString(payload["task_id"])
		command := notificationOptionalString(payload["command"])
		description := notificationOptionalString(payload["description"])
		title := "Background: " + taskID
		if taskID == "" {
			title = "Background: task"
		}
		if description != nil {
			title = *description
		}
		turn = BuildSystemNotificationTurn(b.nextSequence(), b.nextTurnID("bg:started"), loopID, eventType, "running", title, command, map[string]any{
			"task_id": taskID, "command": skillIDValue(command), "description": skillIDValue(description),
		})
	case "bg:tasks_completed":
		taskIDs := notificationAnySlice(payload["task_ids"])
		count, ok := notificationInt(payload["count"])
		if !ok {
			count = len(taskIDs)
		}
		ids := make([]string, 0, len(taskIDs))
		for _, id := range taskIDs {
			ids = append(ids, notificationString(id))
		}
		detail := (*string)(nil)
		if text := strings.Join(ids, ", "); text != "" {
			detail = &text
		}
		turn = BuildSystemNotificationTurn(b.nextSequence(), b.nextTurnID("bg:tasks_completed"), loopID, eventType, backgroundTaskStatus(payload), "Background tasks completed ("+itoa(count)+")", detail, map[string]any{"task_ids": taskIDs, "count": count})
	case "agent:end":
		if b.ActiveTurns[loopID] != nil {
			// The active-turn branch (handleAgentEnd) settles the run.
			return nil
		}
		// A child log can end after its parent turn was already finalized;
		// still settle the run onto whatever parent tool call is published.
		b.settleSubagentRun(loopID, payload)
		ok := agentOK(payload)
		description := notificationOptionalString(payload["description"])
		skillID := notificationOptionalString(payload["skill_id"])
		title := "agent"
		if description != nil {
			title = *description
		} else if skillID != nil {
			title = *skillID
		}
		status := "done"
		if !ok {
			status = "error"
		}
		metadata := map[string]any{
			"skill_id": skillIDValue(skillID), "description": skillIDValue(description),
			"parent_fork_tool_call_id": skillIDValue(notificationOptionalString(payload["parent_fork_tool_call_id"])), "ok": ok,
		}
		if runStatus, valid := payload["run_status"].(string); valid {
			metadata["run_status"] = runStatus
		}
		turnID := notificationString(payload["notification_id"])
		if turnID == "" {
			turnID = b.nextTurnID("agent:end")
		}
		turn = BuildSystemNotificationTurn(b.nextSequence(), turnID, loopID, eventType, status, "Agent: "+title, notificationOptionalString(payload["error"]), metadata)
	default:
		return nil
	}
	return &turn
}

// agentOK mirrors Python's “bool(payload.get("ok", True))“ rather than
// accepting only a JSON boolean. Runtime producers send booleans, but history
// replay and older adapters can surface numeric/string values; preserving
// Python truthiness keeps the terminal status stable across those paths.
func agentOK(payload map[string]any) bool {
	if payload == nil {
		return true
	}
	value, exists := payload["ok"]
	if !exists {
		return true
	}
	return truthyValue(value)
}

func notificationString(value any) string {
	if value == nil {
		return ""
	}
	if text, ok := value.(string); ok {
		return text
	}
	return "" + strings.TrimSpace(toString(value))
}

func toString(value any) string {
	switch x := value.(type) {
	case nil:
		return ""
	case string:
		return x
	case bool:
		if x {
			return "True"
		}
		return "False"
	default:
		return strings.TrimSpace(strings.ReplaceAll(strings.TrimSpace(fmtSprint(value)), "<nil>", ""))
	}
}

func fmtSprint(value any) string {
	// Kept in a tiny helper so notification formatting does not pull the
	// builder's permissive identifier conversion into the public API.
	return fmt.Sprint(value)
}

func notificationOptionalString(value any) *string {
	text := notificationString(value)
	if text == "" {
		return nil
	}
	return &text
}

func skillIDValue(value *string) any {
	if value == nil {
		return nil
	}
	return *value
}

func notificationAnySlice(value any) []any {
	if value == nil {
		return []any{}
	}
	if list := anySlice(value); list != nil {
		return list
	}
	return []any{}
}

func notificationInt(value any) (int, bool) {
	return asInt(value)
}

func itoa(value int) string {
	return strconv.Itoa(value)
}
