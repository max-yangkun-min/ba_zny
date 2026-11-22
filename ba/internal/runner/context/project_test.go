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
	v1 := "item-01: baseline value\nitem-02: baseline value\nitem-03: baseline value\nitem-04: baseline value\nitem-05: baseline value\nitem-06: baseline value\nitem-07: baseline value\nitem-08: baseline value"
	v2 := strings.Replace(v1, "item-02: baseline value", "item-02: updated value", 1)
	rev1, err := Revision(source, v1)
	if err != nil {
		t.Fatal(err)
	}
	atom := serverapi.Atom{Name: "profile", Order: 10, Status: "present", UpdateFormat: "diff", Value: &serverapi.ContextValue{
		Content: v1, Source: source, Display: map[string]any{"title": "Profile"},
	}}
	first, err := Project([]serverapi.Atom{atom}, sessions.History{})
	if err != nil || len(first) != 1 {
		t.Fatalf("first=%v err=%v", first, err)
	}
	atom.Value.Content = v2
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
	content := message["content"].(string)
	wantPatch := "@@ -1,3 +1,3 @@\n item-01: baseline value\n-item-02: baseline value\n+item-02: updated value\n item-03: baseline value"
	if data["update_format"] != "diff" || data["baseline_revision"] != rev1 || !strings.HasPrefix(content, `<context_change key="test/profile" title="Profile">`) || !strings.Contains(content, wantPatch) || strings.Contains(content, "sha256:") || strings.Contains(content, "Refresh reason:") {
		t.Fatalf("diff data=%v content=%v", data, content)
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

func TestProjectRetainsCutPointBaselineAtCompactionBoundaryAndProjectsChanges(t *testing.T) {
	for _, trigger := range []string{"auto", "manual", "forced_retry"} {
		t.Run(trigger, func(t *testing.T) {
			atom := serverapi.Atom{Name: "profile", Order: 10, UpdateFormat: "diff", Status: "present", Value: &serverapi.ContextValue{
				Content: "profile_section_01: active_alpha_configuration\nprofile_section_02: active_bravo_configuration\nprofile_section_03: active_charlie_configuration\nprofile_section_04: active_delta_configuration\nprofile_section_05: active_echo_configuration\nprofile_section_06: active_foxtrot_configuration\nprofile_section_07: active_golf_configuration\nprofile_section_08: active_hotel_configuration",
				Source:  map[string]any{"kind": "test", "form": "diff", "key": "profile", "version": float64(1)}, Display: map[string]any{},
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
			unchanged, err := Project([]serverapi.Atom{atom}, history)
			if err != nil || len(unchanged) != 0 {
				t.Fatalf("cut-point baseline should already be visible without duplicate rehydration: got=%v err=%v", unchanged, err)
			}
			atom.Value.Content = "profile_section_01: active_alpha_configuration\nprofile_section_02: updated_bravo_configuration\nprofile_section_03: active_charlie_configuration\nprofile_section_04: active_delta_configuration\nprofile_section_05: active_echo_configuration\nprofile_section_06: active_foxtrot_configuration\nprofile_section_07: active_golf_configuration\nprofile_section_08: active_hotel_configuration"
			changed, err := Project([]serverapi.Atom{atom}, history)
			if err != nil || len(changed) != 1 || !strings.Contains(string(changed[0].Message), "<context_change") {
				t.Fatalf("expected bounded change against cut-point baseline: got=%v err=%v", changed, err)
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

func TestProjectBoundedChangeUpgradesToSnapshotOnLargeDiffOrAfterEightChanges(t *testing.T) {
	source := map[string]any{"kind": "test", "form": "diff", "key": "matters", "version": float64(1)}
	// Tiny content: <context_change> would exceed 0.75 * <context_snapshot>, so it must upgrade to snapshot.
	tiny := serverapi.Atom{Name: "matters", Order: 10, Status: "present", UpdateFormat: "diff", Value: &serverapi.ContextValue{
		Content: "a\nb\nc", Source: source, Display: map[string]any{"title": "Matters"},
	}}
	first, err := Project([]serverapi.Atom{tiny}, sessions.History{})
	if err != nil || len(first) != 1 {
		t.Fatal(err)
	}
	tiny.Value.Content = "a\nz\nc"
	second, err := Project([]serverapi.Atom{tiny}, sessions.History{Entries: first, ActiveBranch: first[0].ID})
	if err != nil || len(second) != 1 {
		t.Fatal(err)
	}
	var tinyData map[string]any
	_ = json.Unmarshal(second[0].Extra["data"], &tinyData)
	if tinyData["update_format"] != "snapshot" || !strings.Contains(string(second[0].Message), "<context_snapshot") {
		t.Fatalf("oversized change did not upgrade to snapshot: %v %s", tinyData, second[0].Message)
	}

	// Multiline content: up to 8 consecutive <context_change> entries, 9th change resets to <context_snapshot>.
	lines := make([]string, 12)
	for i := range lines {
		lines[i] = "row-baseline-value-" + string(rune('A'+i))
	}
	atom := serverapi.Atom{Name: "matters", Order: 10, Status: "present", UpdateFormat: "diff", Value: &serverapi.ContextValue{
		Content: strings.Join(lines, "\n"), Source: source, Display: map[string]any{"title": "Matters"},
	}}
	entries, err := Project([]serverapi.Atom{atom}, sessions.History{})
	if err != nil || len(entries) != 1 {
		t.Fatal(err)
	}
	tip := entries[0].ID
	for step := 1; step <= 9; step++ {
		lines[1] = "row-updated-" + string(rune('0'+step))
		atom.Value.Content = strings.Join(lines, "\n")
		next, err := Project([]serverapi.Atom{atom}, sessions.History{Entries: entries, ActiveBranch: tip})
		if err != nil || len(next) != 1 {
			t.Fatalf("step %d: %v %v", step, next, err)
		}
		var d map[string]any
		_ = json.Unmarshal(next[0].Extra["data"], &d)
		wantFormat := "diff"
		if step == 9 {
			wantFormat = "snapshot"
		}
		if d["update_format"] != wantFormat {
			t.Fatalf("step %d: got format=%v, want %s", step, d["update_format"], wantFormat)
		}
		next[0].ParentID = tip
		entries = append(entries, next[0])
		tip = next[0].ID
	}
}

func TestUnavailableRetainedValueNeverResurrectsRemovedTombstone(t *testing.T) {
	source := map[string]any{"kind": "test", "form": "snapshot", "key": "retired", "version": float64(1)}
	atom := serverapi.Atom{Name: "retired", Order: 10, Status: "present", Value: &serverapi.ContextValue{
		Content: "initial value", Source: source, Display: map[string]any{"title": "Retired"},
	}}
	initial, err := Project([]serverapi.Atom{atom}, sessions.History{})
	if err != nil || len(initial) != 1 {
		t.Fatal(err)
	}
	history := sessions.History{Entries: initial, ActiveBranch: initial[0].ID}
	atom.Status = "absent"
	removed, err := Project([]serverapi.Atom{atom}, history)
	if err != nil || len(removed) != 1 {
		t.Fatal(err)
	}
	removed[0].ParentID = history.ActiveBranch
	history.Entries = append(history.Entries, removed[0], sessions.Entry{
		ID: "summary", Kind: "compaction", ParentID: removed[0].ID,
		Message: json.RawMessage(`{"role":"user","content":"summary"}`),
	})
	history.ActiveBranch = "summary"

	// Even when Unavailable carries RetainedValue, it must not cross the durable remove tombstone.
	unavailable := serverapi.Atom{
		Name:   "retired",
		Order:  10,
		Status: "unavailable",
		RetainedValue: &serverapi.ContextValue{
			Content: "stale retained value",
			Source:  source,
			Display: map[string]any{"title": "Retired"},
		},
	}
	next, err := Project([]serverapi.Atom{unavailable}, history)
	if err != nil || len(next) != 0 {
		t.Fatalf("Unavailable RetainedValue resurrected removed tombstone: %+v err=%v", next, err)
	}
}

func TestReplacementSourcesKeepLatestStateAcrossCompaction(t *testing.T) {
	for _, source := range []struct{ name, kind, key, form string }{
		{"connector-catalog", "connector-catalog", "connected-connectors", "catalog"},
		{"subagents:roster", "runtime-context", "subagents:roster", "snapshot"},
	} {
		t.Run(source.name, func(t *testing.T) {
			atom := serverapi.Atom{Name: source.name, Status: "present", UpdateFormat: "snapshot", InjectionPolicy: "refresh",
				Value: &serverapi.ContextValue{Content: "OLD_RULES", Source: map[string]any{"kind": source.kind, "key": source.key, "form": source.form},
					Display: map[string]any{"title": "Stable title"}}}
			projectOne := func(history sessions.History) sessions.Entry {
				t.Helper()
				entries, err := Project([]serverapi.Atom{atom}, history)
				if err != nil || len(entries) != 1 {
					t.Fatalf("project: %v %v", entries, err)
				}
				entries[0].ParentID = history.ActiveBranch
				return entries[0]
			}
			old := projectOne(sessions.History{})
			atom.Value.Source["data"] = map[string]any{"replace_previous": true}
			for _, status := range []string{"absent", "present"} {
				atom.Status, atom.Value.Content = status, "暂不可用"
				current := projectOne(sessions.HistoryFromEntries([]sessions.Entry{old}))
				if !strings.Contains(string(current.Extra["source"]), `"replace_previous":true`) {
					t.Fatalf("missing replacement marker: %+v", current)
				}
				if visible := sessions.ReplaceContextSnapshots([]sessions.Entry{old, current}); len(visible) != 1 || visible[0].ID != current.ID {
					t.Fatalf("legacy snapshot retained: %+v", visible)
				}
				rangeData, _ := json.Marshal(map[string]any{"summary_range": map[string]string{"start_entry_id": current.ID, "end_entry_id": current.ID}})
				compaction := sessions.Entry{Kind: "compaction", ID: "summary", ParentID: current.ID, Extra: map[string]json.RawMessage{"data": rangeData}}
				compacted := sessions.HistoryFromEntries([]sessions.Entry{old, current, compaction})
				folded := sessions.ReplaceContextSnapshots(sessions.FoldCompactionEntries(compacted.ActiveBranchEntries()))
				view, _ := json.Marshal(folded)
				if strings.Contains(string(view), "OLD_RULES") || !strings.Contains(string(view), `"replace_previous":true`) {
					t.Fatalf("compaction resurrected old state: %s", view)
				}
				if duplicate, err := Project([]serverapi.Atom{atom}, compacted); err != nil || len(duplicate) != 0 {
					t.Fatalf("same frozen state emitted again: %v %v", duplicate, err)
				}
				atom.Status, atom.Value.Content = "present", "NEW_RULES"
				restored := projectOne(compacted)
				view, _ = json.Marshal(sessions.ReplaceContextSnapshots(append(folded, restored)))
				if strings.Contains(string(view), "暂不可用") || !strings.Contains(string(view), "NEW_RULES") {
					t.Fatalf("model did not recover to current state: %s", view)
				}
			}
		})
	}
}
