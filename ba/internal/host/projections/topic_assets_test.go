package projections

import (
	"encoding/json"
	"reflect"
	"testing"
)

func TestHistoryTopicAssetReferencesPreserveDisplayIdentity(t *testing.T) {
	refs := []any{map[string]any{"topic_id": "topic", "path": "docs/report.txt", "content": "untrusted ignored"}}
	turns, err := NewBuilder(BuilderOptions{}).ProjectHistory(HistoryInput{Entries: []map[string]any{{"kind": "message", "id": "user1", "message": map[string]any{"role": "user", "content": "review this", "topic_asset_refs": refs}}}})
	if err != nil || len(turns) != 1 {
		t.Fatal(turns, err)
	}
	if len(turns[0].TopicAssetRefs) != 1 || turns[0].TopicAssetRefs[0].Path != "docs/report.txt" {
		t.Fatal(turns[0].TopicAssetRefs)
	}
	raw, err := json.Marshal(turns[0])
	if err != nil {
		t.Fatal(err)
	}
	var wire map[string]any
	json.Unmarshal(raw, &wire)
	got := wire["topic_asset_refs"].([]any)[0].(map[string]any)
	if len(got) != 2 || got["topic_id"] != "topic" {
		t.Fatal(got)
	}
}

func TestHistoryTopicAssetReferenceNullAndEmptyWireParity(t *testing.T) {
	for _, test := range []struct{ name, message, want string }{
		{"missing", `{"role":"user","content":"hello"}`, `null`},
		{"null", `{"role":"user","content":"hello","topic_asset_refs":null}`, `null`},
		{"empty", `{"role":"user","content":"hello","topic_asset_refs":[]}`, `[]`},
		{"selected", `{"role":"user","content":"hello","topic_asset_refs":[{"topic_id":"topic","path":"report.md"}]}`, `[{"topic_id":"topic","path":"report.md"}]`},
		{"assistant_missing", `{"role":"assistant","content":"hello"}`, `null`},
		{"assistant_ignores_refs", `{"role":"assistant","content":"hello","topic_asset_refs":[{"topic_id":"topic","path":"report.md"}]}`, `null`},
	} {
		t.Run(test.name, func(t *testing.T) {
			var message map[string]any
			if err := json.Unmarshal([]byte(test.message), &message); err != nil {
				t.Fatal(err)
			}
			turns, err := NewBuilder(BuilderOptions{}).ProjectHistory(HistoryInput{Entries: []map[string]any{{"kind": "message", "id": "message1", "message": message}}})
			if err != nil || len(turns) != 1 {
				t.Fatal(turns, err)
			}
			encoded, err := json.Marshal(turns[0])
			if err != nil {
				t.Fatal(err)
			}
			var wire map[string]json.RawMessage
			if err = json.Unmarshal(encoded, &wire); err != nil {
				t.Fatal(err)
			}
			got, exists := wire["topic_asset_refs"]
			var gotValue, wantValue any
			if !exists {
				t.Fatalf("missing topic_asset_refs: %s", encoded)
			}
			if err := json.Unmarshal(got, &gotValue); err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal([]byte(test.want), &wantValue); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(gotValue, wantValue) {
				t.Fatalf("topic_asset_refs=%s exists=%t want=%s; wire=%s", got, exists, test.want, encoded)
			}
		})
	}
}

func TestHistoryKeepsMixedSkillAndPluginReferences(t *testing.T) {
	refs := []any{
		map[string]any{"provider": "skill", "id": "develop-skill", "label": "开发技能"},
		map[string]any{"provider": "plugin", "plugin": "library", "server": "main", "id": "one", "label": "制度"},
	}
	turns, err := NewBuilder(BuilderOptions{}).ProjectHistory(HistoryInput{Entries: []map[string]any{{"kind": "message", "id": "user", "message": map[string]any{"role": "user", "content": "比较 @开发技能", "refs": refs}}}})
	if err != nil || len(turns) != 1 || len(turns[0].Refs) != 2 {
		t.Fatal(turns, err)
	}
	if turns[0].Refs[0]["provider"] != "skill" || turns[0].Refs[1]["provider"] != "plugin" {
		t.Fatal(turns[0].Refs)
	}
}

func TestHistoryApplicationAttachmentSnapshot(t *testing.T) {
	attachments := []any{map[string]any{"id": "receipt", "label": "报告", "content": "原始结果", "data": map[string]any{"taskId": "internal"}, "files": []any{map[string]any{"name": "报告.html", "session_id": "worker", "path": "报告.html"}}}}
	turns, err := NewBuilder(BuilderOptions{}).ProjectHistory(HistoryInput{Entries: []map[string]any{{"kind": "message", "id": "user1", "message": map[string]any{"role": "user", "content": "任务已完成", "context_attachments": attachments}}}})
	if err != nil || len(turns) != 1 {
		t.Fatal(turns, err)
	}
	raw, _ := json.Marshal(turns[0])
	var wire map[string]any
	json.Unmarshal(raw, &wire)
	if !reflect.DeepEqual(wire["context_attachments"], attachments) {
		t.Fatalf("snapshot changed: %s", raw)
	}
}
