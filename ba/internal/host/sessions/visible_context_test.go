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
