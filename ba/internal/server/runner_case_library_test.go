package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

func TestCaseSourceUsesGoProjectionAndCopiesOnlyChosenWorkspaceFiles(t *testing.T) {
	root, _ := replayFile(t, `{"kind":"context","id":"ctx","log_seq":1,"source":{"kind":"application-text","key":"private"},"message":{"role":"user","content":"private-value"}}
{"kind":"message","id":"u1","parent_id":"ctx","log_seq":2,"message":{"role":"user","content":"@周报 Make a report","refs":[{"provider":"skill","id":"org/report","label":"周报"},{"provider":"plugin","id":"org/plugin","label":"插件"}]}}
{"kind":"message","id":"a1","parent_id":"u1","log_seq":3,"message":{"role":"assistant","content":"Report is ready"}}
`)
	history, _ := sharedTurnsFixture(t, root)
	db := sessionHandlerDB(t)
	if _, err := db.Exec(`UPDATE sessions SET id = 's1' WHERE id = 'owned'`); err != nil {
		t.Fatal(err)
	}
	for name, content := range map[string]string{"report.md": "Done", "code.py": "print(1)", ".private": "must not be listed"} {
		if err := os.WriteFile(filepath.Join(root, "s1", "workspace", name), []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}

	oversized := filepath.Join(root, "s1", "workspace", "large.pdf")
	if err := os.WriteFile(oversized, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(oversized, caseFileLimit+1); err != nil {
		t.Fatal(err)
	}

	mux := http.NewServeMux()
	registerRunnerCaseLibrary(mux, root, sessions.NewReader(db, sessions.SQLite), history,
		NewWorkspaceFileHandlers(WorkspaceFileOptions{Root: root}), nil)
	request := func(body string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/api/internal/runner/case-source", strings.NewReader(body)))
		return w
	}
	if result := request(`{"session_id":"s1","user_id":"u2"}`); result.Code != http.StatusNotFound {
		t.Fatalf("non-owner status %d: %s", result.Code, result.Body.String())
	}
	source := request(`{"session_id":"s1","user_id":"u1"}`)
	var result struct {
		Events []caseEvent    `json:"events"`
		Skills []string       `json:"skills"`
		Files  []caseArtifact `json:"files"`
	}
	if err := json.Unmarshal(source.Body.Bytes(), &result); source.Code != 200 || err != nil {
		t.Fatal(source.Code, source.Body.String(), err)
	}
	if len(result.Events) != 2 || strings.TrimSpace(result.Events[0].Content) != "Make a report" || result.Events[1].Content != "Report is ready" {
		t.Fatalf("unexpected projected events: %+v", result.Events)
	}
	if len(result.Skills) != 1 || result.Skills[0] != "org/report" {
		t.Fatalf("unexpected projected skills: %v", result.Skills)
	}
	gotFiles := map[string]bool{}
	for _, file := range result.Files {
		gotFiles[file.Name] = file.Deliverable
	}
	deliverable, foundCode := gotFiles["code.py"]
	if len(gotFiles) != 2 || !foundCode || deliverable || !gotFiles["report.md"] {
		t.Fatalf("unexpected files: %+v", result.Files)
	}
	const id = "1234567890abcdef1234567890abcdef"
	bad := request(`{"session_id":"s1","user_id":"u1","snapshot_id":"` + id + `","files":["../report.md"]}`)
	if bad.Code < 400 {
		t.Fatal(bad.Code, bad.Body.String())
	}
	large := request(`{"session_id":"s1","user_id":"u1","snapshot_id":"` + id + `","files":["large.pdf"]}`)
	if large.Code != http.StatusRequestEntityTooLarge || !strings.Contains(large.Body.String(), "30 MiB") {
		t.Fatal(large.Code, large.Body.String())
	}
	copied := request(`{"session_id":"s1","user_id":"u1","snapshot_id":"` + id + `","files":["report.md"]}`)
	folder := filepath.Join(root, "session-assets", "home-cases", id)
	content, err := os.ReadFile(filepath.Join(folder, "0"))
	if copied.Code != 200 || err != nil || string(content) != "Done" {
		t.Fatal(copied.Code, copied.Body.String(), string(content), err)
	}
}
