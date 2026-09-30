package runner

import (
	"encoding/json"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"reflect"
	"testing"
	"time"
)

func TestCompleteOutcomeIncludesOnlyRootRunAcrossHandoff(t *testing.T) {
	raw := func(s string) json.RawMessage { return json.RawMessage(s) }
	entries := []sessions.Entry{
		{Kind: "run_start", Timestamp: "2026-09-30T00:00:00Z", Extra: map[string]json.RawMessage{"run_id": raw(`"r1"`), "run_spec": raw(`{"mode":"executing","model":"model"}`)}},
		{Kind: "step_start", Extra: map[string]json.RawMessage{"run_id": raw(`"r1"`), "step_index": raw(`2`)}},
		{Kind: "message", LoopName: "root", Message: raw(`{"role":"assistant","content":"root output"}`)},
		{Kind: "message", LoopName: "child", Message: raw(`{"role":"assistant","content":"child output"}`)},
		{Kind: "run_start", Extra: map[string]json.RawMessage{"run_id": raw(`"r2"`)}},
		{Kind: "message", LoopName: "root", Message: raw(`{"role":"assistant","content":"next output"}`)},
	}
	now, _ := time.Parse(time.RFC3339, "2026-09-30T00:00:03Z")
	out := completeOutcome(entries, "r1", sessions.RunOutcome{Status: "failed", StructuredResult: raw(`{"err_msg":"error"}`)}, now)
	if out.Output != "root output" || out.TurnsUsed != 3 || out.DurationMS == nil || *out.DurationMS != 3000 || out.Mode != "executing" || out.Model != "model" || out.Error != "error" {
		t.Fatalf("outcome: %+v", out)
	}
}

func TestChatInputPreservesExplicitClearsWhenForwarded(t *testing.T) {
	raw := []byte(`{"message":null,"display_message":"","branch_tip":"","headless":false,"thinking_override":false,"compaction_ratio":0,"model_override":"","app_runtime_note":null,"room_note":"","output_schema":null,"kb_note":null}`)
	var input ChatInput
	if err := json.Unmarshal(raw, &input); err != nil {
		t.Fatal(err)
	}
	forwarded, err := json.Marshal(input)
	if err != nil {
		t.Fatal(err)
	}
	var before, after map[string]any
	_ = json.Unmarshal(raw, &before)
	_ = json.Unmarshal(forwarded, &after)
	if !reflect.DeepEqual(before, after) {
		t.Fatalf("forwarded %s", forwarded)
	}
	if err := json.Unmarshal([]byte(`{"registry_token":"secret","session_id":"s1"}`), &input); err != nil {
		t.Fatal(err)
	}
	clean, err := json.Marshal(input)
	if err != nil {
		t.Fatal(err)
	}
	if string(clean) != "{}" {
		t.Fatalf("forwarded server/credential fields: %s", clean)
	}
}
