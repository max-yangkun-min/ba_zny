package context

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestProjectPresentRetainedThenRemoved(t *testing.T) {
	source := map[string]any{"kind": "test", "form": "snapshot", "key": "profile", "version": float64(1), "data": map[string]any{}}
	revision, err := Revision(source, "hello")
	if err != nil || revision != "sha256:0d5f6898ffd16ab7add155c7904340a951120b8ace4d19137dc52296f65c883b" {
		t.Fatalf("revision=%s err=%v", revision, err)
	}
	atom := serverapi.Atom{Name: "profile", Order: 10, Status: "present", Value: &serverapi.ContextValue{Content: "hello", Source: source, Display: map[string]any{}}, InjectionPolicy: "refresh"}
	history := sessions.History{}
	records, err := Project([]serverapi.Atom{atom}, history)
	if err != nil || len(records) != 1 {
		t.Fatalf("first projection: %v %v", records, err)
	}
	var data map[string]any
	if err := json.Unmarshal(records[0].Extra["data"], &data); err != nil || data["revision"] != revision || data["action"] != "published" {
		t.Fatalf("data=%v err=%v", data, err)
	}
	history.Entries = append(history.Entries, records[0])
	history.ActiveBranch = records[0].ID
	records, err = Project([]serverapi.Atom{atom}, history)
	if err != nil || len(records) != 0 {
		t.Fatalf("unchanged emitted: %v %v", records, err)
	}
	atom.Status = "unavailable"
	atom.Value = nil
	records, err = Project([]serverapi.Atom{atom}, history)
	if err != nil || len(records) != 0 {
		t.Fatalf("unavailable cleared context: %v %v", records, err)
	}
	atom.Status = "absent"
	records, err = Project([]serverapi.Atom{atom}, history)
	if err != nil || len(records) != 1 {
		t.Fatalf("removal: %v %v", records, err)
	}
	if err := json.Unmarshal(records[0].Extra["data"], &data); err != nil || data["action"] != "removed" || data["supersedes_entry_id"] != history.ActiveBranch {
		t.Fatalf("removal data=%v err=%v", data, err)
	}
}

func TestProjectDiffMatchesPythonProjector(t *testing.T) {
	source := map[string]any{"kind": "test", "form": "diff", "key": "profile", "version": float64(1), "data": map[string]any{}}
	atom := serverapi.Atom{Name: "profile", Order: 10, Status: "present", UpdateFormat: "diff", Value: &serverapi.ContextValue{
		Content: "a\nb\nc", Source: source, Display: map[string]any{},
	}}
	first, err := Project([]serverapi.Atom{atom}, sessions.History{})
	if err != nil || len(first) != 1 {
		t.Fatalf("first=%v err=%v", first, err)
	}
	atom.Value.Content = "a\nz\nc"
	second, err := Project([]serverapi.Atom{atom}, sessions.History{Entries: first, ActiveBranch: first[0].ID})
	if err != nil || len(second) != 1 {
		t.Fatalf("second=%v err=%v", second, err)
	}
	var data, message map[string]any
	if err := json.Unmarshal(second[0].Extra["data"], &data); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(second[0].Message, &message); err != nil {
		t.Fatal(err)
	}
	patch := "--- test/profile@sha256:a37782153728\n+++ test/profile@sha256:f73dc6a73468\n@@ -1,3 +1,3 @@\n a\n-b\n+z\n c"
	if data["update_format"] != "diff" || data["baseline_revision"] != "sha256:a37782153728f56eea557e5bd79b004d8bff26c43f2d01baa393558c7b659981" || !strings.Contains(message["content"].(string), patch) {
		t.Fatalf("diff data=%v content=%v", data, message["content"])
	}
}
