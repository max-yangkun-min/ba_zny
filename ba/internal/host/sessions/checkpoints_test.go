package sessions

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func messageEntry(id, parent, role, content string) Entry {
	b, _ := json.Marshal(map[string]any{"role": role, "content": content})
	return Entry{Kind: "message", ID: id, ParentID: parent, Message: b, Timestamp: id}
}

func TestListCheckpointsBranchesAndNearestParent(t *testing.T) {
	h := History{Entries: []Entry{
		messageEntry("u1", "", "user", "first"),
		{Kind: "tool", ID: "x1", ParentID: "u1"},
		messageEntry("u2", "x1", "user", "second"),
		messageEntry("sibling", "u1", "user", "other"),
	}}
	all := h.ListCheckpoints(CheckpointUserMessage, nil)
	if len(all.Nodes) != 3 || all.Nodes[1].ParentID == nil || *all.Nodes[1].ParentID != "u1" || all.Nodes[2].ParentID == nil || *all.Nodes[2].ParentID != "u1" {
		t.Fatalf("unexpected all checkpoints: %+v", all)
	}
	branch := "u2"
	got := h.ListCheckpoints(CheckpointUserMessage, &branch)
	if ids := []string{got.Nodes[0].ID, got.Nodes[1].ID}; !reflect.DeepEqual(ids, []string{"u1", "u2"}) || got.LeafID == nil || *got.LeafID != "u2" {
		t.Fatalf("unexpected branch checkpoints: %+v", got)
	}
}

func TestListCheckpointsGranularityAndPreview(t *testing.T) {
	b, _ := json.Marshal(map[string]any{"role": "assistant", "tool_calls": []any{map[string]any{"function": map[string]any{"name": "search"}}}})
	h := History{Entries: []Entry{{Kind: "message", ID: "a", Message: b}, {Kind: "compaction", ID: "c"}}}
	if got := h.ListCheckpoints(CheckpointToolCall, nil); len(got.Nodes) != 1 || got.Nodes[0].ContentPreview != "search" {
		t.Fatalf("tool checkpoint=%+v", got)
	}
	if got := h.ListCheckpoints(CheckpointAny, nil); len(got.Nodes) != 2 || got.Nodes[1].ContentPreview != "compaction" {
		t.Fatalf("any checkpoint=%+v", got)
	}
}

func TestListCheckpointsPreservesNonFiniteMessageContent(t *testing.T) {
	h := History{Entries: []Entry{{Kind: "message", ID: "nan", Message: []byte(`{"role":"user","content":NaN}`)}}}
	got := h.ListCheckpoints(CheckpointUserMessage, nil)
	if len(got.Nodes) != 1 || got.Nodes[0].Content != "nan" || got.Nodes[0].ContentPreview != "nan" {
		t.Fatalf("checkpoint=%+v", got.Nodes)
	}
}

func TestListCheckpointsMatchesPythonTextPartStringification(t *testing.T) {
	message, _ := json.Marshal(map[string]any{
		"role": "user",
		"content": []any{
			map[string]any{"type": "text", "text": true},
			map[string]any{"type": "text", "text": nil},
			map[string]any{"type": "image_url", "text": "not included"},
			map[string]any{"type": "text"},
		},
	})
	h := History{Entries: []Entry{{Kind: "message", ID: "u1", Message: message}}}
	got := h.ListCheckpoints(CheckpointUserMessage, nil)
	if len(got.Nodes) != 1 || got.Nodes[0].Content != "TrueNone" || got.Nodes[0].ContentPreview != "TrueNone" {
		t.Fatalf("checkpoint=%+v", got.Nodes)
	}
}

func TestListCheckpointsStringifiesNonStringToolName(t *testing.T) {
	message, _ := json.Marshal(map[string]any{
		"role": "assistant",
		"tool_calls": []any{
			map[string]any{"function": map[string]any{"name": true}},
		},
	})
	h := History{Entries: []Entry{{Kind: "message", ID: "a1", Message: message}}}
	got := h.ListCheckpoints(CheckpointToolCall, nil)
	if len(got.Nodes) != 1 || got.Nodes[0].ContentPreview != "True" {
		t.Fatalf("checkpoint=%+v", got.Nodes)
	}
}

func TestFileSnapshotStoreLoadsAncestorAndLegacyManifest(t *testing.T) {
	root := t.TempDir()
	manifests := filepath.Join(root, "manifests")
	_ = os.MkdirAll(manifests, 0o755)
	data := []byte(`{"files":{"a.txt":"abc"},"dirs":["empty"],"modes":{"a.txt":493}}`)
	if err := os.WriteFile(filepath.Join(manifests, "ancestor.json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	s := NewFileSnapshotStore(root)
	m, key, err := s.Load("missing", "ancestor")
	if err != nil || key != "ancestor" || m == nil || m.Files["a.txt"] != "abc" || len(m.Dirs) != 1 {
		t.Fatalf("manifest=%+v key=%q err=%v", m, key, err)
	}
	if m, _, err := s.Load("missing"); err != nil || m != nil {
		t.Fatalf("missing manifest=%+v err=%v", m, err)
	}
}
