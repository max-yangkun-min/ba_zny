package llm

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"
)

func TestReasoningDetailsSurviveStreamAndHistory(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		fmt.Fprint(w, `data: {"choices":[{"delta":{"reasoning_details":[{"type":"reasoning.text","index":0,"text":"think","format":"anthropic-claude-v1"},{"type":"reasoning.encrypted","index":1,"data":"opaque"}]}}]}`+"\n\n")
		fmt.Fprint(w, `data: {"choices":[{"delta":{"reasoning_details":[{"index":0,"signature":"sig"},{"index":1,"data":"-tail"},{"type":"reasoning.summary","summary":"summary"}],"content":"answer"},"finish_reason":"stop"}]}`+"\n\ndata: [DONE]\n\n")
	}))
	defer server.Close()
	var thinking string
	answer, err := New().Complete(context.Background(), Request{URL: server.URL, Model: "m"}, func(delta DeltaEvent) {
		if delta.Type == "llm:thinking:delta" {
			thinking += delta.Content
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(answer)
	var history map[string]any
	if err = json.Unmarshal(raw, &history); err != nil {
		t.Fatal(err)
	}
	var want any
	_ = json.Unmarshal([]byte(`[{"type":"reasoning.text","index":0,"text":"think","format":"anthropic-claude-v1","signature":"sig"},{"type":"reasoning.encrypted","index":1,"data":"opaque-tail"},{"type":"reasoning.summary","summary":"summary"}]`), &want)
	if !reflect.DeepEqual(history["_reasoning_details"], want) {
		t.Fatalf("raw blocks lost in history: %s", raw)
	}
	if thinking != "thinksummary" || answer.Reasoning != thinking {
		t.Fatalf("readable thinking=%q answer=%+v", thinking, answer)
	}
}

func TestReasoningDetailsReplayDialectAndFragmentMatrix(t *testing.T) {
	var details []any
	_ = json.Unmarshal([]byte(`[{"index":0,"type":"reasoning.text","text":"first","signature":"sig","unknown":{"keep":true}},{"index":0,"text":" second","signature":"-tail"},{"index":0,"signature":"sig-tail"},{"type":"reasoning.encrypted","data":"one"},{"type":"reasoning.encrypted","data":"two"}]`), &details)
	for _, key := range []string{"_reasoning_details", "reasoning_details"} {
		for _, enabled := range []bool{false, true} {
			original := map[string]any{"role": "assistant", "content": "answer", "_reasoning": "visible", key: details}
			before, _ := json.Marshal(original)
			messages, err := NormalizeMessages([]any{original}, MessageOptions{ReplayReasoning: true, ReasoningContent: true, ReplayReasoningDetails: enabled})
			if err != nil {
				t.Fatal(err)
			}
			result := messages[0].(map[string]any)
			if result["_reasoning_details"] != nil {
				t.Fatal("history field leaked")
			}
			if enabled {
				var want any
				_ = json.Unmarshal([]byte(`[{"index":0,"type":"reasoning.text","text":"first second","signature":"sig-tail","unknown":{"keep":true}},{"type":"reasoning.encrypted","data":"one"},{"type":"reasoning.encrypted","data":"two"}]`), &want)
				raw, _ := json.Marshal(result["reasoning_details"])
				var got any
				_ = json.Unmarshal(raw, &got)
				if !reflect.DeepEqual(got, want) || result["reasoning_content"] != nil {
					t.Fatalf("details replay changed opaque data or duplicated plain reasoning: %s", raw)
				}
			} else if result["reasoning_details"] != nil || result["reasoning_content"] != "visible" {
				t.Fatalf("strict dialect: %#v", result)
			}
			after, _ := json.Marshal(original)
			if string(before) != string(after) {
				t.Fatal("normalization mutated durable history")
			}
		}
	}
}
