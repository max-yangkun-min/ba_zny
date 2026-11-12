package loop

import (
	"bytes"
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

func withEvidenceCounter(ctx context.Context, entries []sessions.Entry) context.Context {
	counter := new(atomic.Int64)
	for _, entry := range entries {
		// JSON field names can contain Unicode escapes. Fall back to the
		// decoder for those spellings; otherwise an absent literal key cannot
		// contribute an evidence number.
		if !bytes.Contains(entry.Message, []byte("_evidence")) && !bytes.Contains(entry.Message, []byte(`\u`)) {
			continue
		}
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
	if counter == nil {
		return
	}
	evidence := result.CompletedEvidence
	if ctx.Err() == nil && !result.IsError && !result.Interrupted && !result.Canceled {
		evidence = append(append([]sessionmcp.Evidence(nil), evidence...), result.Evidence...)
	}
	if len(evidence) == 0 {
		return
	}
	var saved []savedEvidence
	var labels strings.Builder
	labels.WriteString("\n\nEvidence snapshots (cite the exact [n] labels):\n")
	for _, item := range evidence {
		evidence := savedEvidence{Evidence: item, N: counter.Add(1), ToolCallID: fmt.Sprint(message["tool_call_id"]), Loop: loop, Branch: branch}
		saved = append(saved, evidence)
		fmt.Fprintf(&labels, "[%d] %s\n%s\n", evidence.N, item.Title, clipText(item.Text, 2000))
	}
	message["_evidence"] = saved
	runtime := result.Output + labels.String()
	if len(result.ExtraContent) == 0 {
		message["_runtime_content"] = runtime
	} else {
		message["_runtime_content"] = append([]any{map[string]any{"type": "text", "text": runtime}}, result.ExtraContent...)
	}
}
