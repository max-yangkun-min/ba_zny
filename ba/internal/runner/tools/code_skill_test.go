package tools

import (
	"reflect"
	"testing"
)

func TestSkillCommandExpandsArgvWithoutShellAndTracksWorkspace(t *testing.T) {
	manifest := []byte(`{"command":"${SKILL_DIR}/bin/python","args":["${SKILL_DIR}/server.py","${SESSION_DIR}/a;$(touch x)"],"env":{"OUTPUT_DIR":"${SESSION_DIR}"}}`)
	original := map[string]string{"BLADE_API_TOKEN": "session-token"}
	command, err := skillCommand(manifest, "/skills/策略", "/projects/财务 分析", original)
	if err != nil {
		t.Fatal(err)
	}
	if command.Command != "/skills/策略/bin/python" || !reflect.DeepEqual(command.Args, []string{"/skills/策略/server.py", "/projects/财务 分析/a;$(touch x)"}) {
		t.Fatalf("%+v", command)
	}
	if command.Env["OUTPUT_DIR"] != "/projects/财务 分析" || original["OUTPUT_DIR"] != "" || command.Env["BLADE_API_TOKEN"] != "session-token" {
		t.Fatal("environment changed")
	}
	next, err := skillCommand(manifest, "/skills/策略", "/projects/new", original)
	if err != nil || next.Env["OUTPUT_DIR"] != "/projects/new" {
		t.Fatal("workspace template was frozen")
	}
}
func TestSkillCommandRejectsInvalidExistingManifestContract(t *testing.T) {
	for _, manifest := range []string{
		`{"command":"python3","cwd":"/tmp"}`,
		`{"command":"python3","env":null}`,
		`{"command":"python3","args":null}`,
		`{"command":"python3","args":["${OTHER}"]}`,
		`{"command":"./../server"}`,
		`{"command":"${SKILL_DIR}/../server"}`,
		`{"command":"python3"} {}`,
		`{"type":"streamable-http","command":"python3"}`,
	} {
		if _, err := skillCommand([]byte(manifest), "/skill", "/workspace", nil); err == nil {
			t.Errorf("accepted %s", manifest)
		}
	}
}
