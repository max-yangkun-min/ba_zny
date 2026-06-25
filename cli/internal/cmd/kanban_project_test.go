package cmd

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestKanbanProjectUpdateWritesRepo(t *testing.T) {
	var gotMethod string
	var gotPath string
	var body map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotMethod = r.Method
		gotPath = r.URL.Path
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		writeJSON(t, w, kanbanProject{
			ID:        4,
			Name:      "住宿登记 3",
			DirPath:   "/root/住宿登记-3",
			GiteaRepo: "http://host.docker.internal:3000/ly/accommodation-registration-3.git",
			Status:    "pending",
		})
	}))
	defer server.Close()

	out, err := runRootForTest(t, server.URL,
		"kanban", "project", "update",
		"--project-id", "4",
		"--gitea-repo", " http://host.docker.internal:3000/ly/accommodation-registration-3.git ",
	)
	if err != nil {
		t.Fatal(err)
	}
	if gotMethod != http.MethodPatch || gotPath != "/api/agent-board/projects/4" {
		t.Fatalf("request = %s %s", gotMethod, gotPath)
	}
	if body["gitea_repo"] != "http://host.docker.internal:3000/ly/accommodation-registration-3.git" {
		t.Fatalf("body = %#v", body)
	}
	if !strings.Contains(out, "Gitea Repo") || !strings.Contains(out, "accommodation-registration-3.git") {
		t.Fatalf("unexpected output:\n%s", out)
	}
}

func TestKanbanProjectGetReadsRepo(t *testing.T) {
	var gotMethod string
	var gotPath string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotMethod = r.Method
		gotPath = r.URL.Path
		writeJSON(t, w, kanbanProject{
			ID:        4,
			Name:      "住宿登记 3",
			DirPath:   "/root/住宿登记-3",
			GiteaRepo: "ly/accommodation-registration-3",
			Status:    "pending",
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
	if !strings.Contains(out, "ly/accommodation-registration-3") {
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
			ID:        7,
			Name:      "Vibe App",
			DirPath:   "/root/智能助手工作空间/sess-1",
			GiteaRepo: "ly/vibe-app",
			Status:    "pending",
		})
	}))
	defer server.Close()

	t.Setenv(envSessionID, "sess-1")
	out, err := runRootForTest(t, server.URL, "kanban", "project", "current")
	if err != nil {
		t.Fatal(err)
	}
	if gotMethod != http.MethodGet || gotPath != "/api/agent-board/sessions/sess-1/board-project" {
		t.Fatalf("request = %s %s", gotMethod, gotPath)
	}
	if !strings.Contains(out, "看板项目 #7") || !strings.Contains(out, "ly/vibe-app") {
		t.Fatalf("unexpected output:\n%s", out)
	}
}

func TestKanbanProjectBootstrapPostsOnce(t *testing.T) {
	var count int
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		count++
		if r.Method != http.MethodPost || r.URL.Path != "/api/agent-board/projects/4/bootstrap" {
			t.Fatalf("request = %s %s", r.Method, r.URL.Path)
		}
		writeJSON(t, w, kanbanProject{
			ID:        4,
			Name:      "住宿登记",
			DirPath:   "/root/住宿登记",
			GiteaRepo: "ly/app-4",
			Status:    "pending",
		})
	}))
	defer server.Close()

	out, err := runRootForTest(t, server.URL, "kanban", "project", "bootstrap", "--project-id", "4")
	if err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("request count = %d", count)
	}
	if !strings.Contains(out, "ly/app-4") {
		t.Fatalf("unexpected output:\n%s", out)
	}
}
