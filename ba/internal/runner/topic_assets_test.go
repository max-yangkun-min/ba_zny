package runner

import (
	"encoding/json"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestTopicAssetInputAndFrozenRunSpecRoundTrip(t *testing.T) {
	raw := []byte(`{"message":"review","topic_asset_refs":[{"topic_id":"topic","path":"report.md"}],"topic_asset_note":{"refs":[{"topic_id":"topic","path":"report.md"}],"content":"frozen metadata"}}`)
	var input ChatInput
	if err := json.Unmarshal(raw, &input); err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(input)
	if err != nil {
		t.Fatal(err)
	}
	var spec serverapi.RunSpec
	if err = json.Unmarshal(encoded, &spec); err != nil {
		t.Fatal(err)
	}
	if string(spec.TopicAssetRefs) != string(input.TopicAssetRefs) || string(spec.TopicAssetNote) != string(input.TopicAssetNote) || len(spec.TopicAssetNote) == 0 {
		t.Fatal(string(encoded))
	}
	var next ChatInput
	if err = json.Unmarshal([]byte(`{"message":"next"}`), &next); err != nil {
		t.Fatal(err)
	}
	if len(next.TopicAssetRefs) != 0 || len(next.TopicAssetNote) != 0 {
		t.Fatal("normal input inherits previous refs")
	}
}

func TestTopicAssetPresenceOverridesDoNotReviveClearedValues(t *testing.T) {
	for _, raw := range []string{
		`{"topic_asset_refs":[{"topic_id":"topic","path":"report.md"}],"topic_asset_note":{"refs":[{"topic_id":"topic","path":"report.md"}],"content":"frozen"}}`,
		`{"topic_asset_refs":null,"topic_asset_note":null}`,
		`{"topic_asset_refs":[],"topic_asset_note":{"refs":[],"content":""}}`,
	} {
		var input ChatInput
		if err := json.Unmarshal([]byte(raw), &input); err != nil {
			t.Fatal(err)
		}
		input.TopicAssetRefs, input.TopicAssetNote = nil, nil
		encoded, err := json.Marshal(input)
		if err != nil {
			t.Fatal(err)
		}
		var fields map[string]json.RawMessage
		if err = json.Unmarshal(encoded, &fields); err != nil {
			t.Fatal(err)
		}
		if _, exists := fields["topic_asset_refs"]; exists {
			t.Fatalf("presence tracking revived old refs: %s", encoded)
		}
		if _, exists := fields["topic_asset_note"]; exists {
			t.Fatalf("presence tracking revived old note: %s", encoded)
		}
		input.TopicAssetRefs = json.RawMessage(`[]`)
		input.TopicAssetNote = json.RawMessage(`{"refs":[],"content":""}`)
		request := RunRequest{SessionID: "s1", UserID: "alice", RunID: "run-1", Kind: "start", Input: &input}
		encoded, err = json.Marshal(request)
		if err != nil {
			t.Fatal(err)
		}
		var forwarded RunRequest
		if err = json.Unmarshal(encoded, &forwarded); err != nil {
			t.Fatal(err)
		}
		if forwarded.Input == nil || string(forwarded.Input.TopicAssetRefs) != "[]" || string(forwarded.Input.TopicAssetNote) != `{"refs":[],"content":""}` {
			t.Fatalf("StartRun lost explicit empty selection: %s", encoded)
		}
		if err = json.Unmarshal([]byte(`{"message":"next","start_reason":"user"}`), &input); err != nil {
			t.Fatal(err)
		}
		if len(input.TopicAssetRefs) != 0 || len(input.TopicAssetNote) != 0 {
			t.Fatalf("new input retained prior selection: %+v", input)
		}
	}
}
