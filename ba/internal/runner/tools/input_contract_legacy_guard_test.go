package tools

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestLegacyMkdirGuardPreventsForegroundAndBackgroundExecution(t *testing.T) {
	for _, name := range []string{"Bash", "BgBash"} {
		t.Run(name, func(t *testing.T) {
			var spec serverapi.RunSpec
			if err := json.Unmarshal([]byte(`{"enforce_no_space_paths":true}`), &spec); err != nil {
				t.Fatal(err)
			}
			spec.CWD = "/workspace"
			spec.RuntimeType = "sandbox"
			spec.SessionID = "s1"
			spec.UserID = "u"
			spec.BgHostRoot = filepath.Join(t.TempDir(), "bg")
			spec.BgContainerRoot = "/var/blade/bg"
			execution := &inputExecution{}
			dispatcher := &Dispatcher{execution: execution, spec: spec, workspace: t.TempDir()}
			result := dispatcher.Call(context.Background(), "root", name, "mkdir", map[string]any{"command": `mkdir -p "bad name"`, "description": "创建目录"})
			if !result.IsError || execution.command.Text != "" {
				t.Fatalf("mkdir reached execution: result=%+v command=%+v", result, execution.command)
			}
		})
	}
}

func TestMkdirGuardMatchesExistingPythonWords(t *testing.T) {
	data, err := os.ReadFile("testdata/mkdir_guard.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Command string
		Reject  bool
	}
	if err := json.Unmarshal(data, &cases); err != nil {
		t.Fatal(err)
	}
	for _, tc := range cases {
		if got := mkdirPathWithSpace(tc.Command); got != tc.Reject {
			t.Errorf("%q reject=%v want=%v", tc.Command, got, tc.Reject)
		}
	}
}

func TestMkdirGuardFreezesExplicitDisableAndOlderDefault(t *testing.T) {
	for _, tc := range []struct {
		raw    string
		reject bool
	}{
		{`{}`, true}, {`{"enforce_no_space_paths":true}`, true}, {`{"enforce_no_space_paths":false}`, false},
	} {
		var spec serverapi.RunSpec
		if err := json.Unmarshal([]byte(tc.raw), &spec); err != nil {
			t.Fatal(err)
		}
		frozen, err := json.Marshal(spec)
		if err != nil {
			t.Fatal(err)
		}
		if err = json.Unmarshal(frozen, &spec); err != nil {
			t.Fatal(err)
		}
		spec.CWD = "/workspace"
		execution := &inputExecution{}
		d := &Dispatcher{execution: execution, spec: spec}
		result := d.Call(context.Background(), "root", "Bash", "mkdir", map[string]any{"command": `mkdir "bad name"`, "description": "create directory", "env": map[string]any{"BLADE_ENFORCE_NO_SPACE_PATHS": "0"}})
		if result.IsError != tc.reject || (execution.command.Text == "") != tc.reject {
			t.Fatalf("spec=%s result=%+v", tc.raw, result)
		}
	}
}

func TestQwenRepairRunsBeforeMkdirGuard(t *testing.T) {
	for _, exists := range []bool{false, true} {
		execution := &inputExecution{existing: map[string]bool{"/workspace/目录 A/报告 Q1": exists}}
		d := &Dispatcher{execution: execution, spec: serverapi.RunSpec{Model: "qwen3.5", CWD: "/workspace"}}
		result := d.Call(context.Background(), "root", "Bash", "mkdir", map[string]any{"command": `mkdir '目录 A/报告 Q1'`, "description": "create directory"})
		if result.IsError != exists {
			t.Fatalf("original exists=%v result=%+v", exists, result)
		}
		if !exists && execution.command.Text != "mkdir '目录A/报告Q1'" {
			t.Fatal(execution.command)
		}
	}
}

func TestMissingBashDescriptionIsRejectedBeforeExecution(t *testing.T) {
	for _, name := range []string{"Bash", "BgBash"} {
		for _, description := range []any{nil, "", " \t "} {
			execution := &inputExecution{}
			dispatcher := &Dispatcher{execution: execution, spec: serverapi.RunSpec{CWD: "/workspace", RuntimeType: "sandbox"}}
			args := map[string]any{"command": "echo fixture"}
			if description != nil {
				args["description"] = description
			}
			result := dispatcher.Call(context.Background(), "root", name, "call", args)
			if !result.IsError || execution.command.Text != "" {
				t.Fatalf("missing description reached execution: description=%#v result=%+v", description, result)
			}
		}
	}
}
