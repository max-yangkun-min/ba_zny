package tools

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type cwdChangingExecution struct {
	fakeEnvironment
	code int
}

func (e *cwdChangingExecution) Execute(context.Context, execution.Command, func([]byte)) (execution.CommandResult, error) {
	return execution.CommandResult{ExitCode: &e.code, Output: `{"cwd_reset":"/untrusted/command-output"}`}, nil
}
func TestBashRefreshesAuthoritativeCWDBeforeNextFileTool(t *testing.T) {
	for _, exit := range []int{0, 1} {
		t.Run(string(rune('0'+exit)), func(t *testing.T) {
			calls := 0
			endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls++
				var body map[string]any
				_ = json.NewDecoder(r.Body).Decode(&body)
				if body["enrich_mcp"] != false {
					t.Error("ordinary Bash unexpectedly enriched MCP")
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"payload": body["payload"], "current_cwd": "/workspace/created-project"})
			}))
			defer endpoint.Close()
			api, _ := serverapi.New(endpoint.URL, make([]byte, 32))
			environment := &cwdChangingExecution{code: exit}
			d := &Dispatcher{api: api, execution: environment, spec: serverapi.RunSpec{CWD: "/workspace/old"}, lookup: serverapi.Lookup{SessionID: "s1", UserID: "alice"}}
			result := d.Call(context.Background(), "root", "builtin:Bash", "command", map[string]any{"description": "fixture command", "command": "blade project create"})
			if result.IsError != (exit != 0) || calls != 1 || d.cwd() != "/workspace/created-project" || result.Metadata["workspace_changed"] != true {
				t.Fatalf("result=%+v cwd=%q calls=%d", result, d.cwd(), calls)
			}
			d.Call(context.Background(), "root", "file_ops:Read", "read", map[string]any{"file_path": "notes.txt"})
			if environment.path != "/workspace/created-project/notes.txt" {
				t.Fatalf("next tool used stale directory: %s", environment.path)
			}
		})
	}
}
