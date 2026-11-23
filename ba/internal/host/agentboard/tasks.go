package agentboard

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

type Task struct {
	ID                       int64   `json:"id"`
	ProjectID                int64   `json:"project_id"`
	Title                    string  `json:"title"`
	Description              string  `json:"description"`
	Status                   string  `json:"status"`
	AssigneeType             string  `json:"assignee_type"`
	AssigneeName             string  `json:"assignee_name"`
	AgentConfigID            *int64  `json:"agent_config_id"`
	SessionID                *string `json:"session_id"`
	SolutionID               *string `json:"solution_id"`
	BizRoleID                *string `json:"biz_role_id"`
	OriginSessionID          *string `json:"origin_session_id"`
	CreatedAt                string  `json:"created_at"`
	UpdatedAt                string  `json:"updated_at"`
	ExecutionJSON            string  `json:"execution_json"`
	ActiveRunID              *int64  `json:"active_run_id"`
	AssigneeUserID           *string `json:"assignee_user_id"`
	SessionStatus            string  `json:"session_status"`
	SessionIntent            string  `json:"session_intent"`
	HistoryAvailable         *bool   `json:"history_available,omitempty"`
	HistoryUnavailableReason string  `json:"history_unavailable_reason,omitempty"`
	AssigneeDisplayName      *string `json:"assignee_display_name"`
	OriginOwnerUserID        *string `json:"origin_owner_user_id"`
	WorkspaceCleanupURL      string  `json:"workspace_cleanup_url,omitempty"`
	*taskRuntime
}

type taskRuntime struct {
	Description string          `json:"runtime_description"`
	State       string          `json:"runtime_state"`
	Error       string          `json:"runtime_err_msg"`
	EndReason   json.RawMessage `json:"end_reason,omitempty"`
	Outputs     *[]taskOutput   `json:"outputs,omitempty"`
}

type taskOutput struct {
	Type    string `json:"type"`
	Content string `json:"content"`
}

type taskEvent struct {
	runID, id                           int64
	sessionID, sourceID, createdAt      string
	kind, description, message, payload string
}

// Tasks projects a member-checked project's list or a single task through the
// same path. Sessions and assignees join by primary key; active-run events are
// fetched for the whole selection in one query.
func (s *Store) Tasks(ctx context.Context, workspace string, projectID int64, taskID *int64) ([]Task, error) {
	filter := " WHERE t.project_id = ?"
	args := []any{projectID}
	if taskID != nil {
		filter += " AND t.id = ?"
		args = append(args, *taskID)
	}
	rows, err := s.DB.QueryContext(ctx, s.query(`SELECT t.id,t.project_id,t.title,t.description,t.status,
		t.assignee_type,t.assignee_name,t.agent_config_id,t.session_id,t.solution_id,t.biz_role_id,
		t.origin_session_id,t.created_at,t.updated_at,COALESCE(NULLIF(t.execution_json,''),'{}'),
		t.active_run_id,t.assignee_user_id,COALESCE(current.status,''),COALESCE(current.intent,''),
		assignee.display_name,origin.user_id
		FROM agent_board_task t
		LEFT JOIN sessions current ON current.id=NULLIF(t.session_id,'')
		LEFT JOIN sessions origin ON origin.id=NULLIF(t.origin_session_id,'')
		LEFT JOIN users assignee ON assignee.id=NULLIF(t.assignee_user_id,'') AND t.assignee_type='user'`+
		filter+` ORDER BY t.created_at,t.id`), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	tasks := make([]Task, 0)
	hasAgentRun := false
	for rows.Next() {
		var t Task
		if err := rows.Scan(&t.ID, &t.ProjectID, &t.Title, &t.Description, &t.Status, &t.AssigneeType,
			&t.AssigneeName, &t.AgentConfigID, &t.SessionID, &t.SolutionID, &t.BizRoleID, &t.OriginSessionID,
			&t.CreatedAt, &t.UpdatedAt, &t.ExecutionJSON, &t.ActiveRunID, &t.AssigneeUserID, &t.SessionStatus,
			&t.SessionIntent, &t.AssigneeDisplayName, &t.OriginOwnerUserID); err != nil {
			return nil, err
		}
		t.Status = boardColumn(t.Status)
		t.SessionIntent = strings.TrimSpace(t.SessionIntent)
		if strings.HasPrefix(t.SessionIntent, "看板任务 - ") {
			t.SessionIntent = ""
		}
		if t.AssigneeType == "agent" && (t.Status == "ended" || t.Status == "archive") {
			available := t.SessionStatus != ""
			t.HistoryAvailable = &available
			if !available {
				t.HistoryUnavailableReason = "历史会话不可用"
			}
		}
		if t.Status == "archive" {
			var execution struct {
				WorktreeRoot string `json:"worktree_root"`
			}
			if json.Unmarshal([]byte(t.ExecutionJSON), &execution) == nil && execution.WorktreeRoot != "" {
				t.WorkspaceCleanupURL = fmt.Sprintf("/api/agent-board/projects/%d/board-tasks/%d/cleanup", t.ProjectID, t.ID)
			}
		}
		hasAgentRun = hasAgentRun || (t.AssigneeType == "agent" && t.ActiveRunID != nil)
		tasks = append(tasks, t)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if !hasAgentRun {
		return tasks, nil
	}

	events, err := s.taskEvents(ctx, filter, args)
	if err != nil {
		return nil, err
	}
	for i := range tasks {
		t := &tasks[i]
		if t.AssigneeType != "agent" || t.ActiveRunID == nil {
			continue
		}
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		active := slices.DeleteFunc(events[t.ID], func(event taskEvent) bool { return event.runID != *t.ActiveRunID })
		if workspace != "" && t.SessionID != nil && *t.SessionID != "" {
			// Python's GET used to backfill tool events from session history.
			// Overlay that same data without writing from the read path.
			active = mergeTaskHistory(active, workspace, *t.SessionID)
		}
		t.taskRuntime = summarizeTaskEvents(active)
	}
	return tasks, ctx.Err()
}

func (s *Store) taskEvents(ctx context.Context, filter string, args []any) (map[int64][]taskEvent, error) {
	rows, err := s.DB.QueryContext(ctx, s.query(`SELECT e.task_id,e.run_id,e.id,e.session_id,e.source_id,
		e.created_at,e.kind,e.description,e.err_msg,e.payload_json
		FROM agent_board_task t
		JOIN agent_board_task_event e ON e.task_id=t.id AND e.project_id=t.project_id AND e.run_id=t.active_run_id`+
		filter+` AND t.assignee_type='agent' ORDER BY e.created_at,e.id`), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	events := make(map[int64][]taskEvent)
	for rows.Next() {
		var taskID int64
		var e taskEvent
		if err := rows.Scan(&taskID, &e.runID, &e.id, &e.sessionID, &e.sourceID, &e.createdAt,
			&e.kind, &e.description, &e.message, &e.payload); err != nil {
			return nil, err
		}
		events[taskID] = append(events[taskID], e)
	}
	return events, rows.Err()
}

func terminalTaskEvent(kind string) bool {
	switch kind {
	case "stopped", "interrupted", "run_failed", "run_succeeded":
		return true
	}
	return false
}

func summarizeTaskEvents(events []taskEvent) *taskRuntime {
	if len(events) == 0 {
		return nil
	}
	event := events[len(events)-1]
	var submit *taskEvent
	for _, candidate := range events {
		if terminalTaskEvent(candidate.kind) {
			event = candidate
		}
	}
	for i := len(events) - 1; i >= 0; i-- {
		if events[i].kind == "submit_result" {
			submit = &events[i]
			break
		}
	}
	if !terminalTaskEvent(event.kind) && event.kind != "launch_failed" && event.kind != "execution_failed" && submit != nil {
		event = *submit
	}
	runtime := &taskRuntime{Description: event.description, Error: event.message, State: "running"}
	switch {
	case event.kind == "stopped" || event.kind == "interrupted":
		runtime.State = "interrupted"
	case event.kind == "run_queued" || event.kind == "rework_requested":
		runtime.State = "queued"
	case event.message != "" || event.kind == "launch_failed" || event.kind == "execution_failed" || event.kind == "run_failed":
		runtime.State = "error"
	case event.kind == "submit_result" || event.kind == "run_succeeded":
		runtime.State = "success"
	}
	if terminalTaskEvent(event.kind) {
		var fields map[string]json.RawMessage
		_ = json.Unmarshal([]byte(event.payload), &fields)
		runtime.EndReason = fields["end_reason"]
		if runtime.EndReason == nil {
			runtime.EndReason, _ = json.Marshal(event.description)
		}
	}
	if submit != nil {
		var payload struct {
			Outputs []json.RawMessage `json:"outputs"`
		}
		_ = json.Unmarshal([]byte(submit.payload), &payload)
		outputs := make([]taskOutput, 0)
		for _, raw := range payload.Outputs {
			var output taskOutput
			if json.Unmarshal(raw, &output) == nil && output.Type == "text" {
				if output.Content = strings.TrimSpace(output.Content); output.Content != "" {
					outputs = append(outputs, output)
				}
			}
		}
		runtime.Outputs = &outputs
	}
	return runtime
}

func mergeTaskHistory(events []taskEvent, workspace, sessionID string) []taskEvent {
	history, err := sessions.ReadRootUnmaterializedAt(workspace, sessionID)
	if err != nil {
		return events
	}
	type message struct {
		Role       string          `json:"role"`
		ToolCallID string          `json:"tool_call_id"`
		Content    json.RawMessage `json:"content"`
		ToolCalls  []struct {
			ID       string `json:"id"`
			Function struct {
				Name      string          `json:"name"`
				Arguments json.RawMessage `json:"arguments"`
			} `json:"function"`
		} `json:"tool_calls"`
	}
	entries := history.ActiveBranchEntries()
	messages := make([]message, len(entries))
	submitted := make(map[string]bool)
	for i, entry := range entries {
		if json.Unmarshal(entry.Message, &messages[i]) != nil {
			continue
		}
		for _, call := range messages[i].ToolCalls {
			if call.Function.Name == "submit_result" && call.ID != "" {
				submitted[call.ID] = false
			}
		}
	}
	for i, m := range messages {
		if _, expected := submitted[m.ToolCallID]; m.Role != "tool" || !expected {
			continue
		}
		var content string
		_ = json.Unmarshal(m.Content, &content)
		if strings.HasPrefix(content, "__FILE__:") {
			// Only submit acknowledgments need their external content.
			entry := []sessions.Entry{entries[i]}
			if err := sessions.MaterializeRootEntriesAt(workspace, sessionID, entry); err == nil {
				var result message
				if json.Unmarshal(entry[0].Message, &result) == nil {
					_ = json.Unmarshal(result.Content, &content)
				}
			}
		}
		var result struct{ Status string }
		if json.Unmarshal([]byte(content), &result) == nil && result.Status == "submitted" {
			submitted[m.ToolCallID] = true
		}
	}
	bySource := make(map[string]int)
	for i, event := range events {
		if event.sessionID == sessionID {
			bySource[event.sourceID] = i
		}
	}
	for i, m := range messages {
		entry := entries[i]
		if entry.ID == "" {
			continue
		}
		for j, call := range m.ToolCalls {
			kind := "tool_description"
			if call.Function.Name == "submit_result" {
				if !submitted[call.ID] {
					continue
				}
				kind = "submit_result"
			}
			payload := call.Function.Arguments
			var encoded string
			if json.Unmarshal(payload, &encoded) == nil {
				payload = json.RawMessage(encoded)
			}
			var fields map[string]json.RawMessage
			if json.Unmarshal(payload, &fields) != nil {
				continue
			}
			var description, message string
			_ = json.Unmarshal(fields["description"], &description)
			description = strings.TrimSpace(description)
			if description == "" {
				continue
			}
			if kind == "submit_result" {
				_ = json.Unmarshal(fields["err_msg"], &message)
			}
			source := fmt.Sprintf("%s:%d", entry.ID, j)
			event := taskEvent{sessionID: sessionID, sourceID: source, createdAt: entry.Timestamp,
				kind: kind, description: description, message: strings.TrimSpace(message), payload: string(payload)}
			if index, ok := bySource[source]; ok {
				event.id = events[index].id
				events[index] = event
			} else {
				events = append(events, event)
			}
		}
	}
	slices.SortStableFunc(events, func(a, b taskEvent) int {
		if order := strings.Compare(a.createdAt, b.createdAt); order != 0 {
			return order
		}
		// An unpersisted event would be inserted after existing IDs.
		if a.id == 0 && b.id != 0 {
			return 1
		}
		if b.id == 0 && a.id != 0 {
			return -1
		}
		return cmp.Compare(a.id, b.id)
	})
	return events
}
