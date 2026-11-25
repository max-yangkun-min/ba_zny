package tools

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/platformtools"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestPlatformOperationsKeepCLIRequestSemantics(t *testing.T) {
	cases := []struct {
		domain, tool, method, path string
		args                       map[string]any
	}{
		{"pack", "pack_profile_read", "GET", "/api/profile", map[string]any{}},
		{"pack", "pack_layout_apply", "POST", "/api/packs/layout", map[string]any{"ops": []any{map[string]any{"op": "hide", "target": "right.browser"}}}},
		{"pack", "pack_miniapp_set_hidden", "PUT", "/api/me/miniapps/case-desk/hidden", map[string]any{"name": "case-desk", "hidden": true}},
		{"pack", "pack_reset", "POST", "/api/styles/reset", map[string]any{}},
		{"memory", "search", "GET", "/api/memories", map[string]any{"query": "偏好"}},
		{"memory", "list", "GET", "/api/memories", map[string]any{}},
		{"memory", "get", "GET", "/api/memories/3", map[string]any{"id": 3}},
		{"memory", "write", "POST", "/api/memories", map[string]any{"content": "偏好", "type": "feedback"}},
		{"history", "history", "GET", "/api/sessions/old/history", map[string]any{"session_id": "old"}},
		{"history", "files", "GET", "/api/sessions/old/ls/docs/", map[string]any{"session_id": "old", "path": "docs/"}},
		{"history", "search", "GET", "/api/sessions", map[string]any{"query": "报告"}},
		{"kanban", "list", "GET", "/api/agent-board/projects/7/board-tasks", map[string]any{}},
		{"kanban", "get", "GET", "/api/agent-board/projects/7/board-tasks/3", map[string]any{"task_id": 3}},
		{"kanban", "create", "POST", "/api/agent-board/projects/7/board-tasks", map[string]any{"title": "任务", "assignee_type": "agent", "assignee_name": "default"}},
		{"kanban", "update", "PATCH", "/api/agent-board/projects/7/board-tasks/3", map[string]any{"task_id": 3, "status": "ended"}},
		{"kanban", "update", "PATCH", "/api/agent-board/projects/7/board-tasks/3", map[string]any{"project_id": 7, "task_id": 3, "assignee_type": "agent", "assignee_name": "default"}},
		{"kanban", "stop", "POST", "/api/agent-board/projects/7/board-tasks/3/stop", map[string]any{"task_id": 3}},
		{"kanban", "project_current", "GET", "/api/agent-board/sessions/s1/task-container", map[string]any{}},
		{"kanban", "project_get", "GET", "/api/agent-board/projects/7", map[string]any{"project_id": 7}},
		{"kanban", "project_members", "GET", "/api/agent-board/projects/7/members", map[string]any{}},
		{"room", "read", "GET", "/api/room-agent/messages", map[string]any{}},
		{"room", "say", "POST", "/api/room-agent/say", map[string]any{"text": "你好", "mentions": []any{"member-1"}}},
		{"room", "files_list", "GET", "/api/room-agent/files", map[string]any{}},
		{"room", "files_show", "POST", "/api/room-agent/stage", map[string]any{"clear": true}},
		{"topic", "files_list", "GET", "/api/topic-agent/files", map[string]any{}},
		{"ports", "list", "GET", "/api/sessions/s1/ports", map[string]any{}},
		{"ports", "acquire", "POST", "/api/sessions/s1/ports/acquire", map[string]any{}},
		{"ports", "release", "DELETE", "/api/sessions/s1/ports/9000", map[string]any{"port": 9000}},
		{"background", "list", "GET", "/api/sessions/s1/background-tasks", map[string]any{}},
		{"background", "status", "GET", "/api/sessions/s1/background-tasks/bg-1", map[string]any{"task_id": "bg-1"}},
		{"background", "logs", "GET", "/api/sessions/s1/background-tasks/bg-1", map[string]any{"task_id": "bg-1", "tail": 12}},
		{"background", "stop", "POST", "/api/sessions/s1/background-tasks/bg-1/stop", map[string]any{"task_id": "bg-1"}},
		{"project", "create", "POST", "/api/agent-board/projects/from-session", map[string]any{"path": "/root/new", "name": "项目"}},
	}
	for _, tc := range cases {
		t.Run(tc.domain+"-"+tc.tool, func(t *testing.T) {
			count := 0
			gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				count++
				var input platformtools.APIRequest
				if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
					t.Fatal(err)
				}
				if input.UserID != "alice" || input.SessionID != "s1" || input.Token != "run-token" {
					t.Fatal("identity changed")
				}
				body := json.RawMessage(`{}`)
				if strings.HasSuffix(input.Path, "/task-container") {
					if tc.tool != "create" && input.Query.Get("create") != "false" {
						t.Fatal("read created a board")
					}
					body = json.RawMessage(`{"id":7}`)
				}
				if input.Path == tc.path || strings.TrimSuffix(input.Path, "/") == strings.TrimSuffix(tc.path, "/") {
					if input.Method != tc.method {
						t.Fatalf("method=%s", input.Method)
					}
					if tc.domain == "memory" && tc.tool == "search" && input.Query.Get("status") != "active" {
						t.Fatal("disabled memories included")
					}
					var b map[string]any
					_ = json.Unmarshal(input.Body, &b)
					if tc.tool == "create" && tc.domain == "kanban" && b["origin_session_id"] != "s1" {
						t.Fatal("origin missing")
					}
					if tc.tool == "update" && tc.domain == "kanban" && tc.args["assignee_type"] == "agent" && b["origin_session_id"] != "s1" {
						t.Fatal("agent assignment lost completion and stop origin")
					}
					if status := tc.args["status"]; tc.domain == "kanban" && tc.tool == "update" && status != nil && b["status"] != status {
						t.Fatalf("status = %v, want %v", b["status"], status)
					}
					if tc.tool == "stop" && tc.domain == "kanban" && b["requester_session_id"] != "s1" {
						t.Fatal("stop origin missing")
					}
					if tc.domain == "history" && tc.tool == "history" {
						body = json.RawMessage(`{"nodes":[{"role":"user","content":"hello"}]}`)
					}
					if tc.domain == "history" && tc.tool == "files" {
						body = json.RawMessage(`[]`)
					}
					if tc.domain == "project" {
						body = json.RawMessage(`{"workspace_path":"/root/new","workspace_change":{"from":"/root/old","to":"/root/new","copy_current_files":true,"source":"cli:blade","project_id":7,"project_name":"项目","files_copied":3}}`)
					}
				} else if !strings.HasSuffix(input.Path, "/task-container") {
					t.Errorf("unexpected endpoint %s, want %s", input.Path, tc.path)
				}
				_ = json.NewEncoder(w).Encode(platformtools.APIResponse{Status: 200, Body: body})
			}))
			defer gateway.Close()
			api, _ := serverapi.New(gateway.URL, make([]byte, 32))
			api.EnablePluginGateway(gateway.URL)
			exec := &backgroundExecution{}
			d := &Dispatcher{spec: serverapi.RunSpec{SessionID: "s1", UserID: "alice", Mode: "executing", CWD: "/root/old", WorkspaceRoot: "/root/old"}, lookup: serverapi.Lookup{SessionID: "s1", UserID: "alice"}, env: map[string]string{"BLADE_API_TOKEN": "run-token"}, api: api, execution: exec}
			result := d.Call(context.Background(), "root", "lazy:run", "call", map[string]any{"tool": "platform:" + tc.domain + "/" + tc.tool, "arguments": tc.args})
			if result.IsError || count == 0 || exec.command.Text != "" {
				t.Fatalf("result=%+v count=%d command=%s", result, count, exec.command.Text)
			}
			// A project switch must not change the runner CWD before the workspace_change
			// record is durable; the record is handed back for the runner to append.
			if tc.domain == "project" && (d.cwd() != "/root/old" || d.workspaceRoot() != "/root/old" || len(result.AppendRecords) != 1 || result.AppendRecords[0].Kind != "workspace_change") {
				t.Fatalf("project selection=%+v cwd=%s root=%s", result, d.cwd(), d.workspaceRoot())
			}
		})
	}
}
func TestPlatformUIUsesWorkspaceAndRejectsInvalidArguments(t *testing.T) {
	spec := serverapi.RunSpec{SessionID: "s1", UserID: "alice", Mode: "executing", CWD: "/root/work", WorkspaceRoot: "/root/work"}
	environment := &inputExecution{existing: map[string]bool{"/root/work/page.html": true}}
	d := &Dispatcher{spec: spec, execution: environment}
	for _, target := range []string{"inline", "preview"} {
		result := d.Call(context.Background(), "root", "lazy:run", "ui", map[string]any{"tool": "platform:ui/show", "arguments": map[string]any{"html_path": "page.html", "target": target}})
		if result.IsError || !strings.Contains(result.Output, "sourcePath") {
			t.Fatalf("%s=%+v", target, result)
		}
	}
	for _, args := range []map[string]any{{}, {"html_path": "page.html", "url": "https://example.com"}, {"html_path": "../outside.html"}, {"url": "file:///etc/passwd"}, {"html_path": "page.html", "token": "secret"}} {
		result := d.Call(context.Background(), "root", "lazy:run", "ui", map[string]any{"tool": "platform:ui/show", "arguments": args})
		if !result.IsError {
			t.Fatalf("invalid input accepted: %v", args)
		}
	}
	d.spec.Mode = "planning"
	if result := d.Call(context.Background(), "root", "lazy:run", "run", map[string]any{"tool": "platform:ui/show", "arguments": map[string]any{}}); !result.IsError {
		t.Fatal("planning admitted")
	}
}

func TestPlatformHumanAssignmentDoesNotCreateImplicitBoard(t *testing.T) {
	d := &Dispatcher{spec: serverapi.RunSpec{Mode: "executing"}}
	result := d.Call(context.Background(), "root", "lazy:run", "human", map[string]any{"tool": "platform:kanban/create", "arguments": map[string]any{"title": "任务", "assignee_type": "user", "assignee_name": "alice"}})
	if !result.IsError || !strings.Contains(result.Output, "指定项目看板") {
		t.Fatalf("implicit human assignment=%+v", result)
	}
}

func TestHistoryDateFilterUsesLastActivity(t *testing.T) {
	from, to, err := dateRange(map[string]any{"from": "2026-10-14", "to": "2026-10-14"})
	if err != nil {
		t.Fatal(err)
	}
	if !inDates(map[string]any{"created_at": "2026-01-01T00:00:00Z", "updated_at": "2026-10-14T06:00:00Z"}, from, to) {
		t.Fatal("resumed historical conversation excluded")
	}
	if inDates(map[string]any{"created_at": "2026-10-14T00:00:00Z", "updated_at": "2026-10-15T00:00:00Z"}, from, to) {
		t.Fatal("activity outside requested dates included")
	}
}
