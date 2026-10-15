package tools

import (
	"context"

	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestBashCallEnvironmentOverridesAreIsolated(t *testing.T) {
	for _, background := range []bool{false, true} {
		t.Run(map[bool]string{false: "foreground", true: "background"}[background], func(t *testing.T) {
			environment := &backgroundExecution{}
			base := map[string]string{"KEEP": "session", "REPLACE": "session"}
			d := &Dispatcher{env: base, execution: environment, workspace: t.TempDir(), spec: serverapi.RunSpec{
				SessionID: "s1", UserID: "alice", CWD: "/workspace",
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
				BgHostRoot: root, BgContainerRoot: "/var/blade/bg",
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
