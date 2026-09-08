package daemon

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestPublishPluginRejectsPathsOutsideTheSessionRuntime(t *testing.T) {
	workspace := t.TempDir()
	server := &Server{workspace: workspace, home: workspace}
	params := publishPluginParams{
		SessionRoot: workspace,
		Stage:       ".mcp-stage-abc",
		Plugin:      "calendar",
		Marker:      "f00d",
		Files:       []pluginPublishFile{{Path: "plugin.json"}},
	}
	if err := server.validatePluginPublish(params); err == nil {
		t.Fatal("expected a non-session root to be rejected")
	}
}

func TestPublishPluginValidatesOnlyRelativeManifestEntries(t *testing.T) {
	workspace := t.TempDir()
	home := workspace + "/home"
	server := &Server{workspace: workspace, home: home}
	base := publishPluginParams{
		SessionRoot: home + "/.blade/runtime/session-1",
		Stage:       ".mcp-stage-abc",
		Plugin:      "calendar",
		Marker:      "f00d",
		Directories: []string{"skills/calendar"},
		Files:       []pluginPublishFile{{Path: "plugin.json"}, {Path: "skills/calendar/SKILL.md"}},
	}
	if err := server.validatePluginPublish(base); err != nil {
		t.Fatalf("valid publication = %v", err)
	}
	for _, invalid := range []string{"../outside", "nested/../outside", "/absolute", `nested\\outside`, ""} {
		params := base
		params.Files = []pluginPublishFile{{Path: invalid}}
		if err := server.validatePluginPublish(params); err == nil {
			t.Errorf("file %q was accepted", invalid)
		}
	}
}

func TestDispatchPublishPluginUsesTheNarrowContract(t *testing.T) {
	workspace := t.TempDir()
	server := &Server{workspace: workspace, home: workspace}
	params, err := json.Marshal(publishPluginParams{
		SessionRoot: workspace + "/.blade/runtime/session-1",
		Stage:       "wrong-stage",
		Plugin:      "calendar",
		Marker:      "f00d",
		Files:       []pluginPublishFile{{Path: "plugin.json"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	response := server.dispatch(request{Method: "publish_plugin", Params: params})
	if response.OK || !strings.Contains(response.Error, "invalid plugin publication stage") {
		t.Fatalf("unexpected response: %+v", response)
	}
}
