package loop

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

// Actual history reconstruction and HTTP request; only the provider is local.
func TestMissingToolIDsStrictProviderBoundary(t *testing.T) {
	for _, tc := range []struct {
		name, callID, resultID string
		mixed, compacted       bool
	}{
		{name: "valid_control", callID: "valid", resultID: "valid"},
		{name: "absent_no_result", callID: "absent", resultID: "none"},
		{name: "empty_no_result", callID: "empty", resultID: "none"},
		{name: "absent_missing_result_id", callID: "absent", resultID: "absent"},
		{name: "empty_empty_result_id", callID: "empty", resultID: "empty"},
		{name: "absent_empty_result_id", callID: "absent", resultID: "empty"},
		{name: "empty_missing_result_id", callID: "empty", resultID: "absent"},
		{name: "mixed_valid_absent", callID: "absent", resultID: "absent", mixed: true},
		{name: "mixed_valid_empty", callID: "empty", resultID: "empty", mixed: true},
		{name: "absent_survives_compaction", callID: "absent", resultID: "absent", compacted: true},
		{name: "empty_survives_compaction", callID: "empty", resultID: "empty", compacted: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			entry := func(id string, msg map[string]any) sessions.Entry {
				b, e := json.Marshal(msg)
				if e != nil {
					t.Fatal(e)
				}
				return sessions.Entry{Kind: "message", ID: id, LoopName: "root", Message: b}
			}
			call := func(kind string) map[string]any {
				c := map[string]any{"type": "function", "function": map[string]any{"name": "Read", "arguments": "{}"}}
				if kind != "absent" {
					id := kind
					if kind == "empty" {
						id = ""
					}
					c["id"] = id
				}
				return c
			}
			calls := []any{call(tc.callID)}
			if tc.mixed {
				calls = append(calls, call("valid"))
			}
			entries := []sessions.Entry{
				entry("old-user", map[string]any{"role": "user", "content": "earlier task"}),
				entry("old-answer", map[string]any{"role": "assistant", "content": "earlier completed answer"}),
				entry("current-user", map[string]any{"role": "user", "content": "read files"}),
				entry("call", map[string]any{"role": "assistant", "content": "", "tool_calls": calls}),
			}
			if tc.resultID != "none" {
				msg := map[string]any{"role": "tool", "content": "ANONYMOUS_RESULT_MUST_NOT_BE_INVENTED_AS_PAIRED"}
				if tc.resultID != "absent" {
					id := tc.resultID
					if id == "empty" {
						id = ""
					}
					msg["tool_call_id"] = id
				}
				if tc.callID == "valid" {
					msg["content"] = "VALID_RESULT"
				}
				entries = append(entries, entry("result", msg))
			}
			if tc.mixed {
				entries = append(entries, entry("valid-result", map[string]any{"role": "tool", "tool_call_id": "valid", "content": "VALID_RESULT"}))
			}
			entries = append(entries, entry("continue-user", map[string]any{"role": "user", "content": "continue"}))
			if tc.compacted {
				compact := entry("compact", map[string]any{"role": "user", "content": "<compaction-summary>earlier task completed</compaction-summary>"})
				compact.Kind = "compaction"
				compact.Extra = map[string]json.RawMessage{"data": json.RawMessage(`{"summary_range":{"start_entry_id":"old-user","end_entry_id":"old-answer"},"trigger":"auto"}`)}
				entries = append(entries, compact)
			}
			for i := range entries {
				entries[i].LogSeq = uint64(i + 1)
				if i > 0 {
					entries[i].ParentID = entries[i-1].ID
				}
			}
			before, _ := json.Marshal(entries)
			messages := modelHistory(entries)
			beforeMessages, _ := json.Marshal(messages)
			out := os.Getenv("MISSING_ID_EVIDENCE")
			write := func(suffix string, v any) {
				if out != "" {
					raw, e := json.MarshalIndent(v, "", "  ")
					if e != nil {
						t.Fatal(e)
					}
					if e = os.WriteFile(filepath.Join(out, tc.name+suffix), append(raw, '\n'), 0600); e != nil {
						t.Fatal(e)
					}
				}
			}
			write(".entries.json", entries)
			write(".reconstructed.json", messages)
			prepared, err := prepareConversation("test system", messages, serverapi.Provider{}, "", t.TempDir(), "fixture", nil)
			if err != nil {
				t.Fatal(err)
			}
			bodies := make(chan []byte, 1)
			endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var body json.RawMessage
				if e := json.NewDecoder(r.Body).Decode(&body); e != nil {
					t.Error(e)
					return
				}
				bodies <- body
				w.Header().Set("Content-Type", "application/json")
				if violation := missingIDWireViolation(body); violation != "" {
					w.WriteHeader(http.StatusBadRequest)
					_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"message": violation, "type": "invalid_request_error"}})
					return
				}
				fmt.Fprint(w, `{"choices":[{"message":{"role":"assistant","content":"done"},"finish_reason":"stop"}]}`)
			}))
			defer endpoint.Close()
			_, err = llm.New().Complete(context.Background(), llm.Request{URL: endpoint.URL, Model: "fixture", Messages: prepared, ExtraBody: map[string]any{"stream": false}}, nil)
			if err != nil {
				t.Errorf("strict provider rejected retained history: %v", err)
			}
			var body []byte
			select {
			case body = <-bodies:
			default:
				t.Fatal("no actual HTTP request")
			}
			write(".wire.json", json.RawMessage(body))
			t.Logf("actual_provider_body=%s", body)
			after, _ := json.Marshal(entries)
			afterMessages, _ := json.Marshal(messages)
			if !bytes.Equal(before, after) || !bytes.Equal(beforeMessages, afterMessages) {
				t.Fatal("history or reconstructed messages mutated")
			}
			if bytes.Contains(body, []byte("ANONYMOUS_RESULT_MUST_NOT_BE_INVENTED_AS_PAIRED")) {
				t.Error("uncorrelatable result was paired")
			}
			if (tc.mixed || tc.callID == "valid") && !bytes.Contains(body, []byte("VALID_RESULT")) {
				t.Error("valid result lost")
			}
			var request struct {
				Messages []map[string]any `json:"messages"`
			}
			if err := json.Unmarshal(body, &request); err != nil {
				t.Fatal(err)
			}
			synthetic := 0
			hasSummary := false
			var callIDs, syntheticIDs []string
			for _, message := range request.Messages {
				calls, _ := message["tool_calls"].([]any)
				for _, raw := range calls {
					call, _ := raw.(map[string]any)
					id, _ := call["id"].(string)
					callIDs = append(callIDs, id)
				}
				if content, ok := message["content"].(string); ok && strings.Contains(content, "<compaction-summary>") {
					hasSummary = true
				}
				if message["role"] == "tool" && message["content"] == "工具没有返回结果（上一轮被中断）。如果仍需要这一步，请重新调用。" {
					synthetic++
					id, _ := message["tool_call_id"].(string)
					syntheticIDs = append(syntheticIDs, id)
				}
			}
			wantSynthetic := 1
			if tc.callID == "valid" {
				wantSynthetic = 0
			}
			if synthetic != wantSynthetic {
				t.Errorf("synthetic interrupted results = %d; want %d", synthetic, wantSynthetic)
			}
			wantCalls := 1
			if tc.mixed {
				wantCalls++
			}
			if len(callIDs) != wantCalls {
				t.Fatalf("retained calls = %v; want %d", callIDs, wantCalls)
			}
			if tc.callID != "valid" && (len(syntheticIDs) != 1 || syntheticIDs[0] != callIDs[0] || !strings.HasPrefix(callIDs[0], "call_")) {
				t.Errorf("idless retained call was not paired with its synthetic result: calls=%v synthetic=%v", callIDs, syntheticIDs)
			}
			if (tc.callID == "valid" || tc.mixed) && callIDs[len(callIDs)-1] != "valid" {
				t.Error("valid original call ID changed")
			}
			if tc.compacted && (bytes.Contains(body, []byte("earlier completed answer")) || !hasSummary) {
				t.Error("fixture did not use the post-compaction retained suffix")
			}
		})
	}
}

func missingIDWireViolation(body []byte) string {
	var request struct {
		Messages []map[string]any `json:"messages"`
	}
	if json.Unmarshal(body, &request) != nil {
		return "invalid JSON"
	}
	seen, pending := map[string]bool{}, map[string]bool{}
	for _, message := range request.Messages {
		if message["role"] == "tool" {
			id, _ := message["tool_call_id"].(string)
			if !pending[id] {
				return "orphan or repeated tool result"
			}
			delete(pending, id)
			continue
		}
		if len(pending) > 0 {
			return "tool results must close the contiguous assistant batch"
		}
		calls, _ := message["tool_calls"].([]any)
		for _, raw := range calls {
			call, _ := raw.(map[string]any)
			id, _ := call["id"].(string)
			if id == "" || seen[id] {
				return "tool call IDs must be globally unique and nonempty"
			}
			seen[id], pending[id] = true, true
		}
	}
	if len(pending) > 0 {
		return "missing tool results"
	}
	return ""
}
