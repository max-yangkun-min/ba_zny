package cmd

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestKanbanUpdateAgentFlagWritesBizRole(t *testing.T) {
	var body map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPatch || r.URL.Path != "/api/agent-board/projects/5/board-tasks/22" {
			t.Fatalf("request = %s %s", r.Method, r.URL.Path)
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		writeJSON(t, w, kanbanTask{ID: 22, ProjectID: 5, AssigneeType: "agent", AssigneeName: "default", BizRoleID: "default"})
	}))
	defer server.Close()

	_, err := runRootForTest(t, server.URL, "kanban", "update", "22", "--project-id", "5", "--agent", "default")
	if err != nil {
		t.Fatal(err)
	}
	if body["assignee_type"] != "agent" || body["assignee_name"] != "default" {
		t.Fatalf("body = %#v", body)
	}
	// --agent 给的是智能体名字不是 BizRole。不给 --role-id 就不要替服务端编一个，
	// 否则会盖掉看板花名册里那条配置真正的 role。
	if _, ok := body["biz_role_id"]; ok {
		t.Fatalf("body = %#v", body)
	}
	if _, ok := body["solution_id"]; ok {
		t.Fatalf("body = %#v", body)
	}
}

func TestKanbanCreateAgentFlagLeavesInitialStatusToServer(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "origin-session")
	var body map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/agent-board/projects/5/board-tasks" {
			t.Fatalf("request = %s %s", r.Method, r.URL.Path)
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		writeJSON(t, w, kanbanTask{
			ID:           22,
			ProjectID:    5,
			Title:        "实现登记表单",
			Status:       "todo",
			AssigneeType: "agent",
			AssigneeName: "default",
			SolutionID:   "app-dev",
			BizRoleID:    "default",
		})
	}))
	defer server.Close()

	_, err := runRootForTest(t, server.URL,
		"kanban", "create",
		"--project-id", "5",
		"--title", "实现登记表单",
		"--description", "创建住宿登记页面",
		"--agent", "default",
		"--solution-id", "app-dev",
		"--role-id", "default",
	)
	if err != nil {
		t.Fatal(err)
	}
	if body["title"] != "实现登记表单" ||
		body["description"] != "创建住宿登记页面" ||
		body["assignee_type"] != "agent" ||
		body["assignee_name"] != "default" ||
		body["solution_id"] != "app-dev" ||
		body["biz_role_id"] != "default" ||
		body["origin_session_id"] != "origin-session" {
		t.Fatalf("body = %#v", body)
	}
	if _, ok := body["status"]; ok {
		t.Fatalf("create should leave status to server: %#v", body)
	}
}

func TestKanbanCreateHumanFlagLeavesInitialStatusToServer(t *testing.T) {
	var body map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		writeJSON(t, w, kanbanTask{
			ID:           23,
			ProjectID:    5,
			Title:        "确认范围",
			Status:       "todo",
			AssigneeType: "user",
			AssigneeName: "产品负责人",
		})
	}))
	defer server.Close()

	_, err := runRootForTest(t, server.URL,
		"kanban", "create",
		"--project-id", "5",
		"--title", "确认范围",
		"--description", "确认首版范围",
		"--human", "产品负责人",
	)
	if err != nil {
		t.Fatal(err)
	}
	if body["assignee_type"] != "user" || body["assignee_name"] != "产品负责人" {
		t.Fatalf("body = %#v", body)
	}
	if _, ok := body["status"]; ok {
		t.Fatalf("create should leave status to server: %#v", body)
	}
}

func TestKanbanStopSendsOriginSession(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "origin-session")
	var body map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/agent-board/projects/5/board-tasks/22/stop" {
			t.Fatalf("request = %s %s", r.Method, r.URL.Path)
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		writeJSON(t, w, kanbanTask{
			ID:           22,
			ProjectID:    5,
			Status:       "review",
			AssigneeType: "agent",
			AssigneeName: "default",
		})
	}))
	defer server.Close()

	_, err := runRootForTest(t, server.URL,
		"kanban", "stop", "22", "--project-id", "5",
	)
	if err != nil {
		t.Fatal(err)
	}
	if body["requester_session_id"] != "origin-session" {
		t.Fatalf("body = %#v", body)
	}
}

func TestKanbanUpdateAgentCanWriteExplicitSolution(t *testing.T) {
	var body map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		writeJSON(t, w, kanbanTask{ID: 22, ProjectID: 5, AssigneeType: "agent", AssigneeName: "default", SolutionID: "app-dev", BizRoleID: "default"})
	}))
	defer server.Close()

	_, err := runRootForTest(t, server.URL, "kanban", "update", "22", "--project-id", "5", "--agent", "default", "--solution-id", "app-dev", "--role-id", "default")
	if err != nil {
		t.Fatal(err)
	}
	if body["solution_id"] != "app-dev" || body["biz_role_id"] != "default" {
		t.Fatalf("body = %#v", body)
	}
}

func TestKanbanUpdateHumanFlagWritesUser(t *testing.T) {
	var body map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		writeJSON(t, w, kanbanTask{ID: 22, ProjectID: 5, AssigneeType: "user", AssigneeName: "ly"})
	}))
	defer server.Close()

	_, err := runRootForTest(t, server.URL, "kanban", "update", "22", "--project-id", "5", "--human", "ly")
	if err != nil {
		t.Fatal(err)
	}
	if body["assignee_type"] != "user" || body["assignee_name"] != "ly" {
		t.Fatalf("body = %#v", body)
	}
}

func TestKanbanUpdateAssigneeTypeAgentWritesOriginSession(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "origin-session")
	var body map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		writeJSON(t, w, kanbanTask{
			ID:           22,
			ProjectID:    5,
			AssigneeType: "agent",
			AssigneeName: "default",
		})
	}))
	defer server.Close()

	_, err := runRootForTest(
		t,
		server.URL,
		"kanban",
		"update",
		"22",
		"--project-id",
		"5",
		"--assignee-type",
		"agent",
	)
	if err != nil {
		t.Fatal(err)
	}
	if body["assignee_type"] != "agent" ||
		body["origin_session_id"] != "origin-session" {
		t.Fatalf("body = %#v", body)
	}
}
