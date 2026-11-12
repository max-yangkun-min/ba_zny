package loop

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

func TestEvidenceParallelCallsRestoreAndModelView(t *testing.T) {
	ctx := withEvidenceCounter(context.Background(), nil)
	var wg sync.WaitGroup
	var mu sync.Mutex
	var entries []sessions.Entry
	numbers := map[int64]bool{}
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			message := map[string]any{"role": "tool", "tool_call_id": fmt.Sprint("call-", i), "content": "ok"}
			result := ToolResult{Output: "ok", Evidence: []sessionmcp.Evidence{{ID: "same", Title: "Policy", Text: strings.Repeat("原文", 3000), Plugin: "library", Digest: "old"}, {ID: "same", Title: "Other", Text: "second"}}}
			attachEvidence(ctx, message, result, fmt.Sprint("agent:", i), "branch")
			saved := message["_evidence"].([]savedEvidence)
			if len(saved) != 2 || saved[0].ToolCallID != message["tool_call_id"] || saved[0].Branch != "branch" {
				t.Error("call binding lost")
			}
			raw, _ := json.Marshal(message)
			entry := sessions.Entry{Kind: "message", Message: raw}
			restored := entriesToMessages([]sessions.Entry{entry}, true, nil)
			if modelMessage(message)["content"] != restored[0].(map[string]any)["content"] || strings.Contains(modelMessage(message)["content"].(string), "_blade_evidence") {
				t.Error("live/history model view differs")
			}
			mu.Lock()
			defer mu.Unlock()
			for _, item := range saved {
				if numbers[item.N] {
					t.Error("duplicate label")
				}
				numbers[item.N] = true
			}
			entries = append(entries, entry)
		}(i)
	}
	wg.Wait()
	restored := withEvidenceCounter(context.Background(), entries)
	message := map[string]any{"tool_call_id": "new", "content": "ok"}
	result := ToolResult{Evidence: []sessionmcp.Evidence{{ID: "same", Title: "New", Text: "new"}}}
	attachEvidence(restored, message, result, "root", "rewound-branch")
	saved := message["_evidence"].([]savedEvidence)
	if len(saved) != 1 || saved[0].N != 41 {
		t.Fatalf("restored labels=%#v", saved)
	}
	for _, errorResult := range []ToolResult{{IsError: true, Evidence: result.Evidence}, {Interrupted: true, Evidence: result.Evidence}, {Canceled: true, Evidence: result.Evidence}} {
		m := map[string]any{"content": "error"}
		attachEvidence(restored, m, errorResult, "root", "tip")
		if m["content"] != "error" || m["_evidence"] != nil || m["_runtime_content"] != nil {
			t.Fatal("failed call has evidence")
		}
	}
	cancelled, cancel := context.WithCancel(restored)
	cancel()
	m := map[string]any{"content": "stopped"}
	attachEvidence(cancelled, m, result, "root", "tip")
	if m["content"] != "stopped" || m["_evidence"] != nil || m["_runtime_content"] != nil {
		t.Fatal("cancelled call has evidence")
	}
}

func TestCompletedEvidenceSurvivesProgramFailureAndCancellation(t *testing.T) {
	for _, loopName := range []string{"root", "agent:research"} {
		for _, status := range []string{"error", "cancelled", "unconfirmed"} {
			t.Run(loopName+"/"+status, func(t *testing.T) {
				ctx, cancel := context.WithCancel(withEvidenceCounter(context.Background(), nil))
				defer cancel()
				result := ToolResult{Output: "program failed", IsError: true,
					Evidence:          []sessionmcp.Evidence{{ID: "failed-call"}},
					CompletedEvidence: []sessionmcp.Evidence{{ID: "completed-call", Title: "Policy", Text: "saved paragraph"}},
				}
				if status == "cancelled" {
					result.Canceled = true
					cancel()
				}
				if status == "unconfirmed" {
					result.Interrupted = true
				}
				message := map[string]any{"role": "tool", "tool_call_id": "program", "content": result.Output, "_error": true}
				attachEvidence(ctx, message, result, loopName, "tip")
				saved, ok := message["_evidence"].([]savedEvidence)
				if !ok || len(saved) != 1 || saved[0].ID != "completed-call" || saved[0].N != 1 || saved[0].Loop != loopName {
					t.Fatalf("evidence = %#v", saved)
				}
				raw, _ := json.Marshal(message)
				entries := []sessions.Entry{{Kind: "message", LoopName: loopName, Message: raw}}
				if got := modelMessage(message)["content"].(string); !strings.Contains(got, "[1] Policy") || strings.Contains(got, "failed-call") {
					t.Fatalf("model content = %s", got)
				}
				restored := withEvidenceCounter(context.Background(), entries)
				next := map[string]any{"content": "next"}
				attachEvidence(restored, next, ToolResult{CompletedEvidence: result.CompletedEvidence}, loopName, "new-tip")
				if got := next["_evidence"].([]savedEvidence)[0].N; got != 2 {
					t.Fatalf("restored label = %d", got)
				}
			})
		}
	}
}

func TestEvidenceCounterRecognizesEscapedJSONFieldNames(t *testing.T) {
	for _, raw := range []string{
		`{"role":"tool","_evidence":[{"n":7}]}`,
		`{"role":"tool","_evide\u006ece":[{"n":7}]}`,
		`{"role":"tool","\u005fevidence":[{"n":7}]}`,
	} {
		ctx := withEvidenceCounter(context.Background(), []sessions.Entry{{Kind: "message", Message: json.RawMessage(raw)}})
		if got := ctx.Value(evidenceCounterKey{}).(*atomic.Int64).Load(); got != 7 {
			t.Fatalf("evidence key was skipped: %s -> %d", raw, got)
		}
	}
}
