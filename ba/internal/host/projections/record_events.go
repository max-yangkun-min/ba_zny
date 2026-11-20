package projections

import (
	"fmt"
	"strconv"
	"strings"
	"time"

	"gopkg.in/yaml.v3"
)

// RecordUpdate contains turn changes and socket notifications derived from a
// single persisted fact. A transport can publish UIEvents without inventing
// another durable record name.
type RecordUpdate struct {
	Projections []ProjectionEventResult
	UIEvents    []Event
}

func (b *ProjectionBuilder) OnRecordWithError(entry map[string]any, sessionID ...string) (RecordUpdate, error) {
	var update RecordUpdate
	for _, event := range EventsFromRecord(entry) {
		if isRecordUIEvent(event.Type) {
			if len(sessionID) > 0 && sessionID[0] != "" {
				event.SessionID = sessionID[0]
				event.Payload["session_id"] = sessionID[0]
			}
			update.UIEvents = append(update.UIEvents, event)
			continue
		}
		result, err := b.OnEventWithError(event)
		if err != nil {
			return RecordUpdate{}, err
		}
		if list, ok := result.([]ProjectionEventResult); ok {
			update.Projections = append(update.Projections, list...)
		} else if result != nil {
			update.Projections = append(update.Projections, result)
		}
	}
	return update, nil
}

func isRecordUIEvent(name string) bool {
	switch name {
	case "task:updated", "workflow:run:start", "workflow:run:end", "bg:tasks_completed", "artifact:created":
		return true
	}
	return false
}

// EventsFromRecord maps durable control records to the same events on live
// delivery and history replay. Ordinary message records are built by the
// history message reducer; transient LLM deltas enter the builder directly.
func EventsFromRecord(entry map[string]any) []Event {
	kind := asString(entry["kind"])
	loop := stringOrDefault(entry["loop_name"], "root")
	base := map[string]any{"loop_name": loop}
	var at time.Time
	if timestamp := asString(entry["timestamp"]); timestamp != "" {
		at, _ = time.Parse(time.RFC3339Nano, timestamp)
	}
	event := func(name string, payload map[string]any) Event {
		return Event{Type: name, Payload: payload, Timestamp: at}
	}
	if IsCompactionRunControl(entry) {
		trigger := "manual"
		if entry["economical_compaction"] == true {
			trigger = "auto"
		}
		payload := map[string]any{"compaction_id": entry["run_id"], "run_id": entry["run_id"], "loop_name": "root", "trigger": trigger, "durable": true}
		if kind == "run_start" {
			payload["started_at"] = entry["timestamp"]
			return []Event{event("compaction:start", payload)}
		}
		payload["maintenance_terminal"] = true
		payload["reason"] = entry["finish_reason"]
		name := "compaction:end"
		if entry["status"] == "failed" {
			name = "compaction:error"
			payload["reason"] = "对话整理未完成，可以继续发送消息"
		} else if entry["status"] == "interrupted" {
			name = "compaction:abort"
			payload["reason"] = "对话整理已中断，可以继续发送消息"
		}
		return []Event{event(name, payload)}

	}
	switch kind {
	case "tool_bridge":
		data := mapValue(entry["data"])
		bridge := mapValue(data["bridge"])
		deliveryID, _ := entry["id"].(string)
		action, _ := bridge["action"].(string)
		if deliveryID == "" || action == "" {
			return nil
		}
		return []Event{event("loop:tool_bridge", map[string]any{
			"loop_name": loop, "delivery_id": deliveryID,
			"tool_call_id": data["tool_call_id"], "bridge": bridge,
		})}
	case "loop_started":
		spec := mapValue(entry["loop_spec"])
		if loop == "root" || spec == nil || asString(spec["child_run_id"]) == "" {
			return nil
		}
		return []Event{event("agent:start", map[string]any{
			"loop_name": loop, "run_id": spec["child_run_id"], "skill_id": spec["skill_id"],
			"notification_id": "agent:start:" + asString(spec["child_run_id"]),
			"description":     spec["description"], "prompt": spec["prompt"],
			"parent_fork_tool_call_id": spec["parent_tool_call_id"], "started_at": spec["started_at"],
			"durable": true,
		})}
	case "loop_ended":
		if loop == "root" || asString(entry["child_run_id"]) == "" {
			return nil
		}
		return []Event{event("agent:end", map[string]any{
			"loop_name": loop, "run_id": entry["child_run_id"], "skill_id": entry["skill_id"],
			"notification_id": "agent:end:" + asString(entry["child_run_id"]),
			"description":     entry["description"], "parent_fork_tool_call_id": entry["parent_fork_tool_call_id"],
			"ok": entry["is_error"] != true, "error": entry["error"],
			"run_started_at": entry["run_started_at"], "run_duration_ms": entry["run_duration_ms"],
			"run_status": entry["run_status"], "durable": true,
		})}
	case "run_timing":
		data := mapValue(entry["data"])
		if data == nil {
			return nil
		}
		run, parentCall, ok := runTimingFromAnnotation(entry, data)
		if !ok || run.Scope != "subagent" {
			return nil
		}
		return []Event{event("subagent:timing", map[string]any{
			"loop_name": run.LoopID, "run": run, "parent_fork_tool_call_id": parentCall,
			"durable": true,
		})}
	case "workflow_run_started", "workflow_run_ended":
		data := mapValue(entry["data"])
		if data == nil || asString(data["workflow_run_id"]) == "" {
			return nil
		}
		name := "workflow:run:start"
		if kind == "workflow_run_ended" {
			name = "workflow:run:end"
		}
		payload := cloneObject(data)
		payload["loop_name"], payload["durable"] = loop, true
		return []Event{event(name, payload)}
	case "message":
		message := mapValue(entry["message"])
		if message["role"] == "tool" && message["_error"] != true && message["_workspace_changed"] == true {
			name := asString(message["name"])
			payload := map[string]any{
				"loop_name": loop, "tool_call_id": message["tool_call_id"],
				"tool_name": name, "function": map[string]any{"name": name}, "durable": true,
			}
			if paths := anySlice(message["_changed_paths"]); len(paths) > 0 {
				payload["paths"] = paths
			}
			if id := asString(message["_workspace_change_entry_id"]); id != "" {
				if change := mapValue(message["_workspace_change"]); change != nil {
					payload["workspace_change"], payload["entry_id"] = change, id
				}
			}
			events := []Event{event("workspace:changed", payload)}
			if artifact := mapValue(message["_artifact"]); artifact != nil {
				artifact = cloneObject(artifact)
				artifact["loop_name"], artifact["durable"] = loop, true
				events = append(events, event("artifact:created", artifact))
			}
			return events
		}
		if asString(message["_start_reason"]) != "background-completion" {
			return nil
		}
		tasks, ok := entry["background_tasks"].([]any)
		if !ok || len(tasks) == 0 {
			return nil
		}
		completed := make([]Event, 0, len(tasks))
		for _, item := range tasks {
			task := mapValue(item)
			if task == nil || asString(task["task_id"]) == "" {
				continue
			}
			completed = append(completed, event("bg:tasks_completed", map[string]any{
				"loop_name": loop, "task_ids": []any{task["task_id"]}, "count": 1,
				"task_id": task["task_id"], "command": task["command"], "description": task["description"],
				"tasks": []any{task}, "durable": true,
			}))
		}
		return completed
	case "ask_user_answer":
		data := mapValue(entry["data"])
		payload := map[string]any{"loop_name": loop, "entry_id": entry["id"],
			"tool_call_id": data["tool_call_id"], "answer_data": data,
			"client_request_id": entry["client_request_id"], "timestamp": entry["timestamp"], "durable": true}
		return []Event{event("loop:ask_user_answer", payload)}
	case "plan_status":
		data := mapValue(entry["data"])
		base["id"], base["data"] = entry["id"], data
		return []Event{event("plan_status", base), event("task:updated", map[string]any{
			"tasks": tasksFromPlan(asString(data["plan_yaml"])),
		})}
	case "compaction", "tool_result_archive":
		data := mapValue(entry["data"])
		if data == nil {
			data = map[string]any{}
		}
		failed := data["status"] == "failed" || data["fallback_applied"] == true
		interrupted := data["status"] == "interrupted"
		streaming := data["status"] == "streaming"
		message := mapValue(entry["message"])
		if kind == "compaction" && message == nil && !failed && !interrupted && !streaming {
			return nil
		}
		payload := cloneObject(data)
		payload["loop_name"] = loop
		payload["durable"] = true
		payload["compaction_id"] = firstNonEmpty(asString(data["compaction_id"]), asString(entry["id"]))
		if entry["run_id"] != nil {
			payload["run_id"] = entry["run_id"]
		}
		if message != nil {
			payload["content"] = message["content"]
		}
		if kind == "tool_result_archive" {
			_, _, count := objectList(data["archived_files"])
			payload["content"] = fmt.Sprintf("<compaction-summary>\n已归档 %d 个大型工具结果。\n</compaction-summary>", count)
			if summary := asString(data["summary"]); summary != "" {
				payload["content"] = summary
			}
		}
		if failed {
			if _, ok := data["fallback_applied"].(bool); !ok {
				payload["fallback_applied"] = false
			}
		}
		name := "compaction:end"
		if streaming {
			name = "compaction:start"
		} else if interrupted {
			name = "compaction:abort"
		} else if failed {
			name = "compaction:error"
		}
		compactionEvent := event(name, payload)
		compactionEvent.Timestamp = time.Time{}
		return []Event{compactionEvent}
	case "run_end":
		base["status"], base["pause_tool_data"], base["durable"] = entry["status"], entry["pause_tool_data"], true
		return []Event{event("run_end", base)}
	case "child_pause":
		for key, value := range mapValue(entry["data"]) {
			base[key] = value
		}
		base["durable"] = true
		return []Event{event("loop:child_pause", base)}
	case "context":
		base["entry"] = entry
		return []Event{event("context:entry", base)}
	case "workspace_change":
		if entry["requires_confirmation"] == true {
			return nil
		}
		base["workspace_change"], base["entry_id"], base["durable"] = entry["data"], entry["id"], true
		return []Event{event("workspace:changed", base)}
	case "planning_enter", "planning_exit", "mode_change":
		from, to := "executing", "planning"
		if kind == "planning_exit" {
			from, to = to, from
		}
		if kind == "mode_change" {
			data := mapValue(entry["data"])
			from, to = asString(data["from"]), asString(data["to"])
		}
		base["entry_id"], base["from"], base["to"] = entry["id"], from, to
		return []Event{event("mode:change", base)}
	}
	return nil
}

func IsCompactionRunControl(entry map[string]any) bool {
	kind := asString(entry["kind"])
	return (kind == "run_start" || kind == "run_end") &&
		(entry["economical_compaction"] == true || entry["compaction_run"] == true)
}

func tasksFromPlan(content string) []map[string]any {
	var plan struct {
		Steps []map[string]any `yaml:"steps"`
	}
	if strings.TrimSpace(content) == "" || yaml.Unmarshal([]byte(content), &plan) != nil {
		return []map[string]any{}
	}
	tasks := make([]map[string]any, 0)
	var walk func([]map[string]any, string)
	walk = func(steps []map[string]any, prefix string) {
		for i, step := range steps {
			id := prefix + strconv.Itoa(i+1)
			label, _ := step["label"].(string)
			status, _ := step["status"].(string)
			status = strings.ToLower(strings.TrimSpace(status))
			switch status {
			case "pending", "running", "done", "failed", "skipped":
			default:
				status = "pending"
			}
			if status == "running" {
				status = "in_progress"
			}
			skills := []string{}
			if skill, ok := step["skill"].(string); ok && strings.TrimSpace(skill) != "" {
				skills = append(skills, strings.TrimSpace(skill))
			}
			tasks = append(tasks, map[string]any{"id": id, "goal": strings.TrimSpace(label),
				"skills": skills, "depends_on": []string{}, "status": status,
				"result_summary": "", "number": id})
			if raw, ok := step["children"].([]any); ok {
				children := make([]map[string]any, 0, len(raw))
				for _, child := range raw {
					if item, ok := child.(map[string]any); ok {
						children = append(children, item)
					}
				}
				walk(children, id+".")
			}
		}
	}
	walk(plan.Steps, "")
	return tasks
}

func planStatusContent(data map[string]any) map[string]any {
	statuses := mapValue(data["statuses"])
	if statuses == nil {
		statuses = map[string]any{}
	}
	return map[string]any{"plan_yaml": valueOr(data["plan_yaml"], ""), "statuses": statuses}
}
