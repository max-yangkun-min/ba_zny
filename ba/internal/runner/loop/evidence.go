package loop

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync/atomic"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

type evidenceCounterKey struct{}
type savedEvidence struct {
	sessionmcp.Evidence
	N          int64  `json:"n"`
	ToolCallID string `json:"tool_call_id"`
	Loop       string `json:"loop"`
	Branch     string `json:"branch"`
}

// Root and child messages share the locked append-only log. Include inactive
// branches so rewind/resume never reuse a label already saved in the session.
func withEvidenceCounter(ctx context.Context, entries []sessions.Entry) context.Context {
	counter := new(atomic.Int64)
	for _, entry := range entries {
		var message struct {
			Evidence []savedEvidence `json:"_evidence"`
		}
		if json.Unmarshal(entry.Message, &message) != nil {
			continue
		}
		for _, item := range message.Evidence {
			if item.N > counter.Load() {
				counter.Store(item.N)
			}
		}
	}
	return context.WithValue(ctx, evidenceCounterKey{}, counter)
}

func attachEvidence(ctx context.Context, message map[string]any, result ToolResult, loop, branch string) {
	counter, _ := ctx.Value(evidenceCounterKey{}).(*atomic.Int64)
	if counter == nil || ctx.Err() != nil || result.IsError || result.Interrupted || len(result.Evidence) == 0 {
		return
	}
	var saved []savedEvidence
	var labels strings.Builder
	labels.WriteString("\n\nEvidence snapshots (cite the exact [n] labels):\n")
	for _, item := range result.Evidence {
		evidence := savedEvidence{Evidence: item, N: counter.Add(1), ToolCallID: fmt.Sprint(message["tool_call_id"]), Loop: loop, Branch: branch}
		saved = append(saved, evidence)
		fmt.Fprintf(&labels, "[%d] %s\n%s\n", evidence.N, item.Title, clipText(item.Text, 2000))
	}
	message["_evidence"] = saved
	// This same compact provider view is saved and restored by modelHistory.
	runtime := result.Output + labels.String()
	if len(result.ExtraContent) == 0 {
		message["_runtime_content"] = runtime
	} else {
		message["_runtime_content"] = append([]any{map[string]any{"type": "text", "text": runtime}}, result.ExtraContent...)
	}
}
