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

func TestProjectRehydratesContextAfterCompaction(t *testing.T) {
	source := map[string]any{"kind": "test", "form": "snapshot", "key": "profile", "version": float64(1)}
	atom := serverapi.Atom{Name: "profile", Order: 10, Status: "present", Value: &serverapi.ContextValue{
		Content: "current profile", Source: source, Display: map[string]any{},
	}}
	first, err := Project([]serverapi.Atom{atom}, sessions.History{})
	if err != nil || len(first) != 1 {
		t.Fatalf("first=%v err=%v", first, err)
	}
	compaction := sessions.Entry{Kind: "compaction", ID: "summary", ParentID: first[0].ID,
		Message: json.RawMessage(`{"role":"user","content":"<compaction-summary>old work</compaction-summary>"}`)}
	history := sessions.History{Entries: []sessions.Entry{first[0], compaction}, ActiveBranch: compaction.ID}
	next, err := Project([]serverapi.Atom{atom}, history)
	if err != nil || len(next) != 1 {
		t.Fatalf("rehydrated=%v err=%v", next, err)
	}
	var data map[string]any
	if err := json.Unmarshal(next[0].Extra["data"], &data); err != nil || data["reason"] != "rehydrated" {
		t.Fatalf("rehydration reason=%v err=%v", data, err)
	}
}

func TestProjectKeepsContextRetainedOutsideSummaryRange(t *testing.T) {
	source := map[string]any{"kind": "test", "form": "snapshot", "key": "profile", "version": float64(1)}
	atom := serverapi.Atom{Name: "profile", Order: 10, Status: "present", Value: &serverapi.ContextValue{
		Content: "current profile", Source: source, Display: map[string]any{},
	}}
	first, err := Project([]serverapi.Atom{atom}, sessions.History{})
	if err != nil || len(first) != 1 {
		t.Fatalf("first=%v err=%v", first, err)
	}
	first[0].ParentID = "old-user"
	rangeData := json.RawMessage(`{"summary_range":{"start_entry_id":"old-user","end_entry_id":"old-user"}}`)
	entries := []sessions.Entry{
		{Kind: "message", ID: "old-user"}, first[0], {Kind: "message", ID: "current-user", ParentID: first[0].ID},
		{Kind: "compaction", ID: "summary", ParentID: "current-user",
			Message: json.RawMessage(`{"role":"user","content":"<compaction-summary>old work</compaction-summary>"}`),
			Extra:   map[string]json.RawMessage{"data": rangeData}},
	}
	next, err := Project([]serverapi.Atom{atom}, sessions.History{Entries: entries, ActiveBranch: "summary"})
	if err != nil || len(next) != 0 {
		t.Fatalf("retained context was reinjected: %+v err=%v", next, err)
	}
}

func TestProjectRehydratesSnapshotAtCompactionBoundary(t *testing.T) {
	for _, trigger := range []string{"auto", "manual", "forced_retry"} {
		t.Run(trigger, func(t *testing.T) {
			atom := serverapi.Atom{Name: "profile", Status: "present", Value: &serverapi.ContextValue{
				Content: "runtime profile", Source: map[string]any{"kind": "test", "form": "snapshot", "key": "profile", "version": float64(1)}, Display: map[string]any{},
			}}
			first, err := Project([]serverapi.Atom{atom}, sessions.History{})
			if err != nil || len(first) != 1 {
				t.Fatalf("first=%v err=%v", first, err)
			}
			first[0].ParentID = "old"
			data, _ := json.Marshal(map[string]any{"trigger": trigger, "summary_range": map[string]string{"start_entry_id": "old", "end_entry_id": first[0].ID}})
			entries := []sessions.Entry{
				{Kind: "message", ID: "old"}, first[0],
				{Kind: "message", ID: "current", ParentID: first[0].ID},
				{Kind: "compaction", ID: "summary", ParentID: "current", Message: json.RawMessage(`{"role":"assistant","content":"summary"}`), Extra: map[string]json.RawMessage{"data": data}},
			}
			history := sessions.History{Entries: entries, ActiveBranch: "summary"}
			next, err := Project([]serverapi.Atom{atom}, history)
			want := 1
			if trigger == "forced_retry" {
				want = 0
			}
			if err != nil || len(next) != want {
				t.Fatalf("rehydrated=%v want=%d err=%v", next, want, err)
			}
			if want == 1 {
				next[0].ParentID = "summary"
				history.Entries = append(history.Entries, next[0])
				history.ActiveBranch = next[0].ID
				again, err := Project([]serverapi.Atom{atom}, history)
				if err != nil || len(again) != 0 {
					t.Fatalf("duplicate rehydration=%v err=%v", again, err)
				}
			}
		})
	}
}

func TestUnavailableBaselineAfterCompactionRespectsRemovalAndPolicy(t *testing.T) {
	for _, tc := range []struct {
		name, retention string
		removed         bool
		want            int
	}{
		{name: "baseline", retention: "baseline", want: 1},
		{name: "removed", retention: "baseline", removed: true},
		{name: "visible-only"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			atom := serverapi.Atom{Name: "owned-catalog", Order: 532, Status: "present", Value: &serverapi.ContextValue{
				Content: "last complete catalog", Source: map[string]any{"kind": "catalog", "key": "owned", "form": "catalog", "version": 1}, Display: map[string]any{"title": "目录"},
			}}
			records, err := Project([]serverapi.Atom{atom}, sessions.History{})
			if err != nil || len(records) != 1 {
				t.Fatalf("initial: %v %v", records, err)
			}
			history := sessions.History{Entries: records, ActiveBranch: records[0].ID}
			if tc.removed {
				atom.Status = "absent"
				removed, err := Project([]serverapi.Atom{atom}, history)
				if err != nil || len(removed) != 1 {
					t.Fatalf("remove: %v %v", removed, err)
				}
				removed[0].ParentID = history.ActiveBranch
				history.Entries = append(history.Entries, removed...)
				history.ActiveBranch = removed[0].ID
			}
			history.Entries = append(history.Entries, sessions.Entry{ID: "summary", Kind: "compaction", ParentID: history.ActiveBranch, Message: json.RawMessage(`{"role":"user","content":"summary"}`)})
			history.ActiveBranch = "summary"
			atom.Status, atom.Value, atom.UnavailableRetention = "unavailable", nil, tc.retention
			next, err := Project([]serverapi.Atom{atom}, history)
			if err != nil || len(next) != tc.want {
				t.Fatalf("retained after compaction: %v %v", next, err)
			}
			if tc.want > 0 {
				var data map[string]any
				if err := json.Unmarshal(next[0].Extra["data"], &data); err != nil {
					t.Fatal(err)
				}
				if data["reason"] != "rehydrated" || data["full_content"] != "last complete catalog" {
					t.Fatalf("rehydrated data: %v", data)
				}
				if !strings.Contains(string(next[0].Message), "last complete catalog") {
					t.Fatal("complete catalog was not restored")
				}
			}
		})
	}
}
