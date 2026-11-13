package loop

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
)

func TestKnownContextTextReachesProviderWithoutChangingHistory(t *testing.T) {
	raw, err := os.ReadFile("testdata/model_history.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Root []struct {
			Entries []sessions.Entry `json:"entries"`
		} `json:"root"`
	}
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	entries := fixture.Root[len(fixture.Root)-1].Entries
	before, _ := json.Marshal(entries)
	messages, err := llm.NormalizeMessages(modelHistory(entries), llm.MessageOptions{})
	if err != nil {
		t.Fatal(err)
	}
	var captured map[string]any
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := json.NewDecoder(r.Body).Decode(&captured); err != nil {
			t.Error(err)
		}
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"choices":[{"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}`)
	}))
	defer endpoint.Close()
	schema := map[string]any{"type": "function", "function": map[string]any{"name": "use_tool", "parameters": map[string]any{"type": "object", "properties": map[string]any{"version": map[string]any{"const": "sha256:keep"}}}}}
	_, err = llm.New().Complete(context.Background(), llm.Request{URL: endpoint.URL, Model: "test", Messages: messages, Tools: []any{schema}, ExtraBody: map[string]any{"stream": false}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := json.Marshal(captured["messages"])
	text := string(body)
	for _, unwanted := range []string{"工具说明版本", "oldhash", "newhash", "date-info/today", "web-capabilities", `\"description\":\"\"`} {
		if strings.Contains(text, unwanted) {
			t.Errorf("provider received retired text %q", unwanted)
		}
	}
	for _, wanted := range []string{"session:personal-assistant（可用）", "append_task、delegate_task、send_user_message、stop_task", "context_removed", "sha256:keep", "2026-11-13T18:11:00+08:00"} {
		if !strings.Contains(text, wanted) {
			t.Errorf("provider lost %q", wanted)
		}
	}
	sentTools, _ := json.Marshal(captured["tools"])
	expectedTools, _ := json.Marshal([]any{schema})
	if !bytes.Equal(sentTools, expectedTools) {
		t.Fatal("tool schema changed")
	}
	after, _ := json.Marshal(entries)
	if !bytes.Equal(before, after) {
		t.Fatal("model projection mutated stored history")
	}
	// Live entry conversion must use the same text view as history replay.
	for _, entry := range entries {
		if entry.Kind != "context" {
			continue
		}
		live, ok := entryModelMessage(entry)
		if sessions.IsRetiredModelContext(entry) {
			if ok {
				t.Fatal("live reminder survived")
			}
			continue
		}
		history := entriesToMessages([]sessions.Entry{entry}, false, nil)
		if !ok || len(history) != 1 || !sameMessages([]any{live}, history) {
			t.Fatalf("live/history mismatch: %s", entry.ID)
		}
	}
}
