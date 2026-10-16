package projections

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/pycompat"
)

func TestEmptyProjectionUsesPythonDefaultsAndNulls(t *testing.T) {
	x := TurnProjection{ID: "x", Sequence: 1, TurnID: "x", LoopID: "root", Kind: KindMessage, Role: RoleAssistant, Status: StatusStreaming, Blocks: []ContentBlock{}, ToolCalls: []ToolCallProjection{}, DurationMS: nil, ContextWindow: 0}
	b, err := json.Marshal(x)
	if err != nil {
		t.Fatal(err)
	}
	var got map[string]any
	if err = json.Unmarshal(b, &got); err != nil {
		t.Fatal(err)
	}
	if got["blocks"] == nil || got["tool_calls"] == nil {
		t.Fatalf("defaults must be arrays: %s", b)
	}
	for _, key := range []string{"model", "usage", "memory_refs", "started_at", "duration_ms", "post_chat_followup"} {
		if _, ok := got[key]; !ok {
			t.Errorf("missing %s: %s", key, b)
		}
	}
}

func TestStateSnapshotTypical(t *testing.T) {
	started := time.Date(2026, 9, 4, 1, 2, 3, 123456789, time.UTC)
	s := NewTurnState("turn-1", "root", nil, 8192, nil, started)
	s.Blocks = append(s.Blocks, ContentBlock{Type: ContentText, Content: "hello", ToolCallID: nil, DeliveryID: nil, ToolName: nil, DisplayName: nil})
	modelStart := "2026-09-04T01:02:03.500000+00:00"
	duration := 1500
	s.ModelStartedAt = &modelStart
	s.ModelDurationMS = &duration
	got, err := s.Finalize(2, StatusCompleted, started.Add(9*time.Second))
	if err != nil {
		t.Fatal(err)
	}
	if got.DurationMS == nil || *got.DurationMS != 1500 || got.StartedAt == nil || *got.StartedAt != modelStart {
		t.Fatalf("snapshot=%+v", got)
	}
	if len(got.Blocks) != 1 || got.Blocks[0].Content != "hello" {
		t.Fatalf("blocks=%+v", got.Blocks)
	}
	b, _ := json.Marshal(got)
	var round TurnProjection
	if err = json.Unmarshal(b, &round); err != nil {
		t.Fatal(err)
	}
	if round.ID != got.ID || round.StartedAt == nil || *round.StartedAt != *got.StartedAt || len(round.Blocks) != len(got.Blocks) {
		t.Fatalf("round trip changed projection: %s", b)
	}
}

func TestUnknownStatusesAreExplicitlyRejected(t *testing.T) {
	if ValidateTurnStatus("bogus") == nil || ValidateToolCallStatus("bogus") == nil || ValidateContextAction("bogus") == nil {
		t.Fatal("unknown values must be rejected")
	}
	if _, err := (&TurnState{}).Finalize(1, "bogus", time.Time{}); err == nil {
		t.Fatal("finalize accepted unknown status")
	}
}

func TestToolStatusFromResult(t *testing.T) {
	for _, tc := range []struct {
		in   any
		want ToolCallStatus
	}{
		{`{"error":"bad"}`, ToolError}, {`{"result":{"error":"bad"}}`, ToolError}, {`"Cancelled by user"`, ToolCancelled}, {`plain`, ToolDone}, {`{"_tool_pending":true,"actual":42}`, ToolDone},
	} {
		if got := ToolStatusFromResult(tc.in); got != tc.want {
			t.Errorf("%v: got %q want %q", tc.in, got, tc.want)
		}
	}
	for _, input := range []string{`{"error":null}`, `{"error":""}`, `{"error":false}`, `{"result":{"error":null}}`} {
		if got := ToolStatusFromResult(input); got != ToolDone {
			t.Errorf("%s: got %q", input, got)
		}
	}
}

func TestPatchDataPreservesAbsentMembers(t *testing.T) {
	b, err := json.Marshal(PatchData{})
	if err != nil {
		t.Fatal(err)
	}
	if string(b) != `{}` {
		t.Fatalf("got %s", b)
	}
}

func TestOpenArchiveAndNullableWorkspaceRoundTrip(t *testing.T) {
	null := any(nil)
	p := PatchData{WorkspaceChanged: map[string]any{"tool_call_id": null, "tool_name": null}}
	b, err := json.Marshal(p)
	if err != nil {
		t.Fatal(err)
	}
	if string(b) != `{"workspace_changed":{"tool_call_id":null,"tool_name":null}}` {
		t.Fatalf("got %s", b)
	}
	var archive TurnProjection
	if err := json.Unmarshal([]byte(`{"archived_files":[{"relative_path":"x","future":true}]}`), &archive); err != nil {
		t.Fatal(err)
	}
	if len(archive.ArchivedFiles) != 1 || archive.ArchivedFiles[0]["future"] != true {
		t.Fatalf("archive=%v", archive.ArchivedFiles)
	}
	b, err = json.Marshal(archive)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(b), `"future":true`) || !strings.Contains(string(b), `"relative_path":"x"`) {
		t.Fatalf("archive round trip=%s", b)
	}
}

func TestRawNumberAndTimestampFormsRoundTrip(t *testing.T) {
	var x TurnProjection
	if err := json.Unmarshal([]byte(`{"blocks":[{"type":"text","content":1.0}],"first_token_delivery_ms":123.0,"saved_ratio":1.0}`), &x); err != nil {
		t.Fatal(err)
	}
	b, err := json.Marshal(x)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(b), `"content":1.0`) || !strings.Contains(string(b), `"first_token_delivery_ms":123.0`) || !strings.Contains(string(b), `"saved_ratio":1.0`) {
		t.Fatalf("number forms lost: %s", b)
	}
	_, aware, err := ParseStartedAt("2026-09-04T01:02:03+08:00")
	if err != nil || !aware {
		t.Fatalf("aware timestamp: %v %v", aware, err)
	}
}

func TestContentDefaultAndConstructedOpenFloatUsePythonForms(t *testing.T) {
	var block ContentBlock
	if err := json.Unmarshal([]byte(`{"type":"text"}`), &block); err != nil {
		t.Fatal(err)
	}
	b, err := json.Marshal(block)
	if err != nil || !strings.Contains(string(b), `"content":""`) {
		t.Fatalf("omitted content default: %s (%v)", b, err)
	}
	if err := json.Unmarshal([]byte(`{"type":"text","content":null}`), &block); err != nil {
		t.Fatal(err)
	}
	b, err = json.Marshal(block)
	if err != nil || !strings.Contains(string(b), `"content":null`) {
		t.Fatalf("explicit null content: %s (%v)", b, err)
	}
	tool := ToolCallProjection{Result: map[string]any{"value": float64(1), "small": 1e-5}}
	b, err = json.Marshal(tool)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(b), `"value":1.0`) || !strings.Contains(string(b), `"small":1e-05`) {
		t.Fatalf("constructed float forms: %s", b)
	}
	var changed ContentBlock
	if err := json.Unmarshal([]byte(`{"type":"text","content":"old"}`), &changed); err != nil {
		t.Fatal(err)
	}
	changed.Content = float64(1)
	b, err = json.Marshal(changed)
	if err != nil || !strings.Contains(string(b), `"content":1.0`) {
		t.Fatalf("changed content: %s (%v)", b, err)
	}
	turn := TurnProjection{ArchivedFiles: []map[string]any{{"ratio": float64(1)}}, Usage: nil}
	b, err = json.Marshal(turn)
	if err != nil || !strings.Contains(string(b), `"ratio":1.0`) || !strings.Contains(string(b), `"usage":null`) {
		t.Fatalf("concrete open fields: %s (%v)", b, err)
	}
	if got := pycompat.FloatJSON(1e16); got != "1e+16" {
		t.Fatalf("large float=%s", got)
	}
}

func TestSnapshotDurationOnlyComesFromModelTiming(t *testing.T) {
	started := time.Date(2026, 9, 4, 1, 2, 3, 0, time.UTC)
	s := NewTurnState("t", "root", nil, 0, nil, started)
	got, err := s.Snapshot(1, StatusStreaming, started.Add(1_001_000*time.Microsecond))
	if err != nil {
		t.Fatal(err)
	}
	if got.DurationMS != nil {
		t.Fatalf("duration must be null when unmeasured, got %d", *got.DurationMS)
	}
	zero := 0
	s.ModelDurationMS = &zero
	got, err = s.Snapshot(2, StatusStreaming, time.Time{})
	if err != nil {
		t.Fatal(err)
	}
	if got.DurationMS == nil || *got.DurationMS != 0 {
		t.Fatalf("real zero duration must survive: %#v", got.DurationMS)
	}
}

func TestPendingToolMetadataDoesNotConsumeResultContent(t *testing.T) {
	r := NewHistoryReducer(NewProjectionBuilder(nil, nil))
	entries := []map[string]any{
		{"kind": "message", "id": "assistant", "message": map[string]any{"role": "assistant", "tool_calls": []any{map[string]any{"id": "slow", "type": "function", "function": map[string]any{"name": "Work", "arguments": "{}"}}}}},
		{"kind": "message", "id": "pending", "message": map[string]any{"role": "tool", "tool_call_id": "slow", "content": `{"_tool_pending":true}`, "_tool_pending": true}},
	}
	if err := r.Append(entries, nil); err != nil {
		t.Fatal(err)
	}
	if r.Turns()[0].ToolCalls[0].Status != ToolPending {
		t.Fatal("pending metadata lost")
	}
	actual := `{"_tool_pending":true,"actual":42}`
	if err := r.Append([]map[string]any{{"kind": "message", "id": "real", "message": map[string]any{"role": "tool", "tool_call_id": "slow", "content": actual}}}, nil); err != nil {
		t.Fatal(err)
	}
	call := r.Turns()[0].ToolCalls[0]
	if call.Status != ToolDone || call.Result != actual {
		t.Fatalf("actual content misread: %+v", call)
	}
}
