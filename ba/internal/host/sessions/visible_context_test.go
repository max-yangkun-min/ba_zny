package sessions

import (
	"encoding/json"
	"testing"
)

func TestVisibleContextEntriesKeepsCurrentTurnAcrossRepeatedCompactions(t *testing.T) {
	compaction := func(id, parent, end string) Entry {
		data, _ := json.Marshal(map[string]any{"summary_range": map[string]string{
			"start_entry_id": "user-1", "end_entry_id": end,
		}})
		return Entry{Kind: "compaction", ID: id, ParentID: parent,
			Message: json.RawMessage(`{"role":"user","content":"summary"}`),
			Extra:   map[string]json.RawMessage{"data": data}}
	}
	entries := []Entry{
		{Kind: "message", ID: "user-1"}, {Kind: "message", ID: "answer-1"},
		{Kind: "message", ID: "user-2"}, {Kind: "message", ID: "answer-2"},
		compaction("summary-1", "answer-2", "answer-1"),
		{Kind: "message", ID: "user-3"}, {Kind: "message", ID: "answer-3"},
		compaction("summary-2", "answer-3", "answer-2"),
	}
	visible := VisibleContextEntries(entries)
	if len(visible) != 3 || visible[0].ID != "summary-2" || visible[1].ID != "user-3" || visible[2].ID != "answer-3" {
		t.Fatalf("visible after repeated compactions=%+v", visible)
	}
}

func TestVisibleContextEntriesKeepsContextBeforeCurrentUser(t *testing.T) {
	data := json.RawMessage(`{"summary_range":{"end_entry_id":"context-1"}}`)
	entries := []Entry{
		{Kind: "message", ID: "old", Message: json.RawMessage(`{"role":"user"}`)},
		{Kind: "context", ID: "context-1", ParentID: "old", Message: json.RawMessage(`{"role":"user","content":"runtime"}`)},
		{Kind: "message", ID: "current", ParentID: "context-1", Message: json.RawMessage(`{"role":"user","content":"request"}`)},
		{Kind: "compaction", ID: "summary", ParentID: "current", Message: json.RawMessage(`{"role":"user","content":"summary"}`), Extra: map[string]json.RawMessage{"data": data}},
		{Kind: "context", ID: "context-2", ParentID: "summary", Message: json.RawMessage(`{"role":"user","content":"updated runtime"}`)},
	}
	visible := VisibleContextEntries(entries)
	if len(visible) != 4 || visible[0].ID != "summary" || visible[1].ID != "context-1" || visible[2].ID != "context-2" || visible[3].ID != "current" {
		t.Fatalf("visible order=%+v", visible)
	}
}

func TestFoldCompactionIgnoresMetadataOnlyAttempts(t *testing.T) {
	for _, status := range []string{"interrupted", "skipped", "failed"} {
		data, _ := json.Marshal(map[string]string{"trigger": "manual", "status": status})
		entries := []Entry{
			{Kind: "message", ID: "u1", Message: json.RawMessage(`{"role":"user","content":"hi"}`)},
			{Kind: "message", ID: "a1", Message: json.RawMessage(`{"role":"assistant","content":"hello"}`)},
			{Kind: "compaction", ID: "c1", Extra: map[string]json.RawMessage{"data": data}},
		}
		if got := FoldCompactionEntries(entries); len(got) != len(entries) {
			t.Fatalf("%s compaction dropped history: kept %d of %d", status, len(got), len(entries))
		}
	}
}

func TestFoldCompactionSynthesizesCutPointBaselinesWithoutLeakingDiffs(t *testing.T) {
	makeCtx := func(id, parent, kind, key, form, content, rev, action, reason string, order int) Entry {
		src, _ := json.Marshal(map[string]any{"kind": kind, "key": key, "form": form})
		d := map[string]any{
			"contribution_name": key,
			"order":             order,
			"revision":          rev,
			"action":            action,
			"reason":            reason,
			"update_format":     form,
		}
		if action != "removed" {
			d["full_content"] = content
		}
		data, _ := json.Marshal(d)
		msg, _ := json.Marshal(map[string]any{"role": "user", "content": content})
		return Entry{
			Kind: "context", ID: id, ParentID: parent, LoopName: "root",
			Message: msg,
			Extra:   map[string]json.RawMessage{"source": src, "data": data},
		}
	}

	entries := []Entry{
		{Kind: "message", ID: "u0", LoopName: "root", Message: json.RawMessage(`{"role":"user","content":"start"}`)},
	}
	parent := "u0"
	var lastDiffID string
	for i := 1; i <= 17; i++ {
		id := "diff-" + string(rune('a'+i-1))
		form := "diff"
		if i == 1 {
			form = "snapshot"
		}
		content := "todo_v" + string(rune('0'+(i%10)))
		e := makeCtx(id, parent, "application-text", "pa:todo", form, content, "rev-"+id, "changed", form, 20)
		entries = append(entries, e)
		parent = id
		lastDiffID = id
	}
	// Earlier ordered baseline source (order=10) should appear before order=20 in synthesized baselines.
	envEntry := makeCtx("ctx-env", parent, "runtime-context", "env", "snapshot", "cwd=/workspace", "rev-env", "initial", "snapshot", 10)
	// Revoked source and legacy pa:input-time at <= end_entry_id must NOT be resurrected.
	removedInit := makeCtx("ctx-rem-1", "ctx-env", "plugin-context", "widget", "snapshot", "old-widget", "rev-w1", "published", "initial", 30)
	removedTomb := makeCtx("ctx-rem-2", "ctx-rem-1", "plugin-context", "widget", "snapshot", "<context_removed />", "", "removed", "absent", 30)
	legacyTime := makeCtx("ctx-time", "ctx-rem-2", "application-text", "pa:input-time", "snapshot", "2026-10-19 10:00", "rev-t", "published", "changed", 5)
	uCurrent := Entry{Kind: "message", ID: "u-keep", ParentID: "ctx-time", LoopName: "root", Message: json.RawMessage(`{"role":"user","content":"keep me"}`)}
	compData, _ := json.Marshal(map[string]any{
		"trigger":       "auto",
		"summary_range": map[string]string{"start_entry_id": "u0", "end_entry_id": "ctx-time"},
	})
	comp := Entry{
		Kind: "compaction", ID: "comp-1", ParentID: "u-keep", LoopName: "root",
		Message: json.RawMessage(`{"role":"user","content":"<compaction-summary>done</compaction-summary>"}`),
		Extra:   map[string]json.RawMessage{"data": compData},
	}
	// Pre-upgrade redundant rehydrated entry after compaction with same revision should be deduplicated.
	dupRehydrated := makeCtx("ctx-rehyd", "comp-1", "application-text", "pa:todo", "snapshot", "todo_v7", "rev-"+lastDiffID, "published", "rehydrated", 20)
	entries = append(entries, envEntry, removedInit, removedTomb, legacyTime, uCurrent, comp, dupRehydrated)

	visible := FoldCompactionEntries(entries)
	if len(visible) != 4 {
		t.Fatalf("expected [comp-1, baseline(env), baseline(pa:todo), u-keep], got %d entries: %+v", len(visible), visible)
	}
	if visible[0].ID != "comp-1" ||
		visible[1].ID != "ctx:baseline:comp-1:runtime-context/env" ||
		visible[2].ID != "ctx:baseline:comp-1:application-text/pa:todo" ||
		visible[3].ID != "u-keep" {
		t.Fatalf("unexpected visible IDs: %s, %s, %s, %s", visible[0].ID, visible[1].ID, visible[2].ID, visible[3].ID)
	}
	var msg map[string]any
	_ = json.Unmarshal(visible[2].Message, &msg)
	body, _ := msg["content"].(string)
	if body == "" || body[:17] != "<context_snapshot" {
		t.Fatalf("expected machine-readable <context_snapshot>, got %q", body)
	}
}
