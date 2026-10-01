package tools

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestBashCallEnvironmentOverridesAreIsolated(t *testing.T) {
	for _, background := range []bool{false, true} {
		t.Run(map[bool]string{false: "foreground", true: "background"}[background], func(t *testing.T) {
			environment := &backgroundExecution{}
			base := map[string]string{"KEEP": "session", "REPLACE": "session"}
			d := &Dispatcher{env: base, execution: environment, workspace: t.TempDir(), spec: serverapi.RunSpec{
				SessionID: "s1", UserID: "alice", RuntimeType: "sandbox", CWD: "/workspace",
				BgHostRoot: filepath.Join(t.TempDir(), "bg_logs"), BgContainerRoot: "/var/blade/bg",
			}}
			name := "bash:Bash"
			if background {
				name = "bash:BgBash"
			}
			args := map[string]any{"command": "echo hello", "description": "describe", "env": map[string]any{
				"REPLACE": "call", "EMPTY": "", "NUMBER": float64(3), "BOOLEAN": true, "NULL": nil,
				"BLADE_TOOL_DESCRIPTION": "override description",
			}}
			if background {
				args["env"].(map[string]any)["BLADE_BG_ROOT"] = "/untrusted/override"
			}
			result := d.Call(context.Background(), "root", name, "call", args)
			if result.IsError || result.Interrupted {
				t.Fatalf("result=%+v", result)
			}
			want := map[string]string{"KEEP": "session", "REPLACE": "call", "EMPTY": "", "NUMBER": "3", "BOOLEAN": "True", "NULL": "None", "BLADE_TOOL_DESCRIPTION": "override description"}
			if background {
				want["BLADE_BG_ROOT"] = "/var/blade/bg"
			}
			if !reflect.DeepEqual(environment.command.Env, want) {
				t.Fatalf("command env=%v want=%v", environment.command.Env, want)
			}
			if !reflect.DeepEqual(base, map[string]string{"KEEP": "session", "REPLACE": "session"}) {
				t.Fatalf("mutated frozen environment: %v", base)
			}
			delete(args, "env")
			result = d.Call(context.Background(), "root", name, "next", args)
			if result.IsError || result.Interrupted || environment.command.Env["REPLACE"] != "session" || environment.command.Env["BLADE_TOOL_DESCRIPTION"] != "describe" {
				t.Fatalf("next call inherited overrides: result=%+v env=%v", result, environment.command.Env)
			}
		})
	}
}

func TestBashRejectsInvalidCallEnvironmentBeforeExecution(t *testing.T) {
	for _, raw := range []any{"not an object", []any{"KEY=value"}, map[string]any{"": "empty key"}, map[string]any{"BAD=KEY": "value"}, map[string]any{"NUL": "bad\x00value"}} {
		for _, background := range []bool{false, true} {
			environment := &backgroundExecution{}
			root := filepath.Join(t.TempDir(), "not-created")
			d := &Dispatcher{execution: environment, workspace: t.TempDir(), spec: serverapi.RunSpec{
				RuntimeType: "sandbox", BgHostRoot: root, BgContainerRoot: "/var/blade/bg",
			}}
			name := "Bash"
			if background {
				name = "BgBash"
			}
			result := d.Call(context.Background(), "root", name, "bad", map[string]any{"description": "fixture command", "command": "echo test", "env": raw})
			if !result.IsError || environment.command.Text != "" {
				t.Fatalf("invalid env %v reached execution: result=%+v", raw, result)
			}
			if _, err := os.Stat(root); !os.IsNotExist(err) {
				t.Fatalf("invalid env created background control files: %v", err)
			}
		}
	}
}

func TestDaemonBashForwardsCallEnvironmentThroughExistingRPC(t *testing.T) {
	var sent map[string]string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			Method string `json:"method"`
			Params struct {
				Env map[string]string `json:"env"`
			} `json:"params"`
		}
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Error(err)
		}
		if request.Method == "execute_command" {
			sent = request.Params.Env
		}
		_, _ = w.Write([]byte(`{"result":{"ok":true,"result":{"output":"ok","exit_code":0}}}`))
	}))
	defer server.Close()
	api, err := serverapi.New(server.URL, make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	spec := serverapi.RunSpec{SessionID: "s1", UserID: "alice", RuntimeType: "daemon", PathNamespace: "native", CWD: `C:\work`}
	environment, err := execution.Open(context.Background(), spec, api, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer environment.Close()
	d := &Dispatcher{execution: environment, spec: spec, env: map[string]string{"KEEP": "base", "REPLACE": "base"}}
	result := d.Call(context.Background(), "root", "bash:Bash", "call", map[string]any{"description": "fixture command", "command": "echo test", "env": map[string]any{"REPLACE": "call"}})
	if result.IsError || result.Interrupted || !reflect.DeepEqual(sent, map[string]string{"KEEP": "base", "REPLACE": "call", "BLADE_TOOL_DESCRIPTION": "fixture command"}) {
		t.Fatalf("result=%+v daemon env=%v", result, sent)
	}
}
