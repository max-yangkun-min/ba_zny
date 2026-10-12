package tools

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestMCPToolNamesNeverSelectBuiltinExecution(t *testing.T) {
	for _, name := range []string{"Bash", "BgBash", "Read", "Write", "Edit", "Ls", "Grep", "AskUserQuestion", "ExitPlanMode", "update_plan", "submit_result"} {
		t.Run(name, func(t *testing.T) {
			requests := 0
			endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				requests++
				var value map[string]any
				if err := json.NewDecoder(r.Body).Decode(&value); err != nil {
					t.Fatal(err)
				}
				if r.URL.Path != "/api/internal/runner/plugins/run" || value["source"] != "session:sdk" || value["tool"] != name {
					t.Errorf("wrong platform request=%v", value)
				}
				_, _ = w.Write([]byte(`{"output":"MCP result"}`))
			}))
			defer endpoint.Close()
			api, err := serverapi.New(endpoint.URL, make([]byte, 32))
			if err != nil {
				t.Fatal(err)
			}
			api.EnablePluginGateway(endpoint.URL)
			env := &fakeEnvironment{}
			d := &Dispatcher{spec: serverapi.RunSpec{Mode: "executing"}, api: api, execution: env, lookup: serverapi.Lookup{SessionID: "s1", UserID: "alice", EffectiveMode: "executing"}}
			result := d.Call(context.Background(), "root", "mcp_sdk:"+name, "call", map[string]any{"command": "no-local-exec"})
			if result.IsError || result.Output != "MCP result" || requests != 1 || env.path != "" || env.command.Text != "" {
				t.Fatalf("MCP dispatched incorrectly: %+v env=%+v requests=%d", result, env, requests)
			}
		})
	}
}
