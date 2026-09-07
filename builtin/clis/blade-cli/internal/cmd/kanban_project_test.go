package cmd

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestKanbanProjectGetShowsLocalGit(t *testing.T) {
	var gotMethod string
	var gotPath string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotMethod = r.Method
		gotPath = r.URL.Path
		writeJSON(t, w, kanbanProject{
			ID:            4,
			Name:          "住宿登记 3",
			WorkspacePath: "/root/住宿登记-3",
			Status:        "pending",
		})
	}))
	defer server.Close()

	out, err := runRootForTest(t, server.URL, "kanban", "project", "get", "--project-id", "4")
	if err != nil {
		t.Fatal(err)
	}
	if gotMethod != http.MethodGet || gotPath != "/api/agent-board/projects/4" {
		t.Fatalf("request = %s %s", gotMethod, gotPath)
	}
	if !strings.Contains(out, "Workspace: /root/住宿登记-3") {
		t.Fatalf("unexpected output:\n%s", out)
	}
}

func TestKanbanProjectCurrentUsesSessionID(t *testing.T) {
	var gotMethod string
	var gotPath string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotMethod = r.Method
		gotPath = r.URL.Path
		writeJSON(t, w, kanbanProject{
			ID:            7,
			Name:          "Vibe App",
			WorkspacePath: "/root/智能助手工作空间/sess-1",
			Status:        "pending",
		})
	}))
	defer server.Close()

	t.Setenv(envSessionID, "sess-1")
	out, err := runRootForTest(t, server.URL, "kanban", "project", "current")
	if err != nil {
		t.Fatal(err)
	}
	if gotMethod != http.MethodGet || gotPath != "/api/agent-board/sessions/sess-1/task-container" {
		t.Fatalf("request = %s %s", gotMethod, gotPath)
	}
	if !strings.Contains(out, "看板项目 #7") ||
		!strings.Contains(out, "Workspace: /root/智能助手工作空间/sess-1") {
		t.Fatalf("unexpected output:\n%s", out)
	}
}

func TestKanbanProjectCurrentShowsWorkspace(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(t, w, kanbanProject{
			ID:            7,
			Name:          "Vibe App",
			WorkspacePath: "/root/智能助手工作空间/sess-1",
			Status:        "pending",
		})
	}))
	defer server.Close()

	t.Setenv(envSessionID, "sess-1")
	out, err := runRootForTest(t, server.URL, "kanban", "project", "current")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "Workspace: /root/智能助手工作空间/sess-1") {
		t.Fatalf("unexpected output:\n%s", out)
	}
}
