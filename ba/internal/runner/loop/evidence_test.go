package loop

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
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
	for _, errorResult := range []ToolResult{{IsError: true, Evidence: result.Evidence}, {Interrupted: true, Evidence: result.Evidence}} {
		m := map[string]any{"content": "error"}
		attachEvidence(restored, m, errorResult, "root", "tip")
		if m["content"] != "error" {
			t.Fatal("failed call has evidence")
		}
	}
	cancelled, cancel := context.WithCancel(restored)
	cancel()
	m := map[string]any{"content": "stopped"}
	attachEvidence(cancelled, m, result, "root", "tip")
	if m["content"] != "stopped" {
		t.Fatal("cancelled call has evidence")
	}
}
