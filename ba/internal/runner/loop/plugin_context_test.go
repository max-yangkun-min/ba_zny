package loop

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	contextproject "github.com/blade-hq/blade-agent/ba/internal/runner/context"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestPluginSelectionFailureReplacesOldModelContent(t *testing.T) {
	history := sessions.History{}
	atom := serverapi.Atom{Name: "plugin_entities", Order: 56, Status: "present", UpdateFormat: "snapshot", InjectionPolicy: "refresh", Value: &serverapi.ContextValue{Content: "A unique old policy text", Source: map[string]any{"kind": "plugin-entities", "key": "selection", "form": "diff", "version": "v1", "data": map[string]any{"replace_previous": true}}}}
	appendAtom := func() int {
		t.Helper()
		entries, err := contextproject.Project([]serverapi.Atom{atom}, history)
		if err != nil {
			t.Fatal(err)
		}
		for _, entry := range entries {
			entry.ParentID = history.ActiveBranch
			history.Entries = append(history.Entries, entry)
			history.ActiveBranch = entry.ID
		}
		return len(entries)
	}
	if appendAtom() != 1 {
		t.Fatal("initial missing")
	}
	for range 4 {
		if appendAtom() != 0 {
			t.Fatal("unchanged repeated")
		}
	}
	atom.Value.Content = "B selected item读取失败"
	if appendAtom() != 1 {
		t.Fatal("failure not published")
	}
	raw, _ := json.Marshal(modelHistory(history.ActiveBranchEntries()))
	if strings.Contains(string(raw), "A unique old policy text") || !strings.Contains(string(raw), "B selected item") {
		t.Fatalf("stale model content: %s", raw)
	}
	atom.Status = "absent"
	if appendAtom() != 1 {
		t.Fatal("clear not published")
	}
	raw, _ = json.Marshal(modelHistory(history.ActiveBranchEntries()))
	if strings.Contains(string(raw), "B selected item") || strings.Contains(string(raw), "A unique old policy text") {
		t.Fatalf("clear retained content: %s", raw)
	}
	atom.Status = "present"
	atom.Value.Content = "restored policy"
	atom.Value.Source["version"] = "v2"
	if appendAtom() != 1 {
		t.Fatal("digest replacement not restored")
	}
}
