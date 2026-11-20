package tools

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type cwdChangingExecution struct {
	fakeEnvironment
	code int
	cwd  *loop.CWDState
}

func (e *cwdChangingExecution) Execute(context.Context, execution.Command, func([]byte)) (execution.CommandResult, error) {
	e.cwd.CommitWorkspace("/workspace/created-project")
	return execution.CommandResult{ExitCode: &e.code, Output: `{"cwd_reset":"/untrusted/command-output"}`}, nil
}
func TestBashUsesRunnerCWDWithoutEnrichment(t *testing.T) {
	for _, exit := range []int{0, 1} {
		t.Run(string(rune('0'+exit)), func(t *testing.T) {
			calls := 0
			endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls++
			}))
			defer endpoint.Close()
			api, _ := serverapi.New(endpoint.URL, make([]byte, 32))
			cwd := loop.NewCWDState("/workspace/old", "/workspace/old")
			environment := &cwdChangingExecution{code: exit, cwd: cwd}
			d := &Dispatcher{api: api, execution: environment, cwdState: cwd, spec: serverapi.RunSpec{CWD: "/workspace/old"}, lookup: serverapi.Lookup{SessionID: "s1", UserID: "alice"}}
			result := d.Call(context.Background(), "root", "builtin:Bash", "command", map[string]any{"description": "fixture command", "command": "echo fixture"})
			if result.IsError != (exit != 0) || calls != 0 || d.cwd() != "/workspace/created-project" || result.Metadata["workspace_changed"] != true {
				t.Fatalf("result=%+v cwd=%q calls=%d", result, d.cwd(), calls)
			}
			d.Call(context.Background(), "root", "file_ops:Read", "read", map[string]any{"file_path": "notes.txt"})
			if environment.path != "/workspace/created-project/notes.txt" {
				t.Fatalf("next tool used stale directory: %s", environment.path)
			}
		})
	}
}
