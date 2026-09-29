package llm

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestCompleteAggregatesToolCallAndContent(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if got := r.Header.Get("Authorization"); got != "Bearer key" {
			t.Errorf("authorization = %q", got)
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"hello\",\"tool_calls\":[{\"index\":0,\"id\":\"call\",\"type\":\"function\",\"function\":{\"name\":\"Bash\",\"arguments\":\"{\\\"command\\\":\"}}]}}]}\n\n")
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"check cwd\",\"tool_calls\":[{\"index\":0,\"id\":\"call\",\"type\":\"function\",\"function\":{\"name\":\"Bash\",\"arguments\":\"\\\"pwd\\\"}\"}}]}}]}\n\n")
		fmt.Fprint(w, "data: [DONE]\n\n")
	}))
	defer server.Close()
	client := New()
	var deltas []string
	message, err := client.Complete(context.Background(), Request{URL: server.URL, Model: "m", APIKey: "key", Messages: []any{map[string]any{"role": "user", "content": "hi"}}}, func(delta DeltaEvent) { deltas = append(deltas, delta.Content) })
	if err != nil {
		t.Fatal(err)
	}
	if message.Content != "hello" || len(deltas) != 1 || deltas[0] != "hello" {
		t.Fatalf("content = %#v, deltas = %#v", message, deltas)
	}
	if len(message.ToolCalls) != 1 || message.ToolCalls[0].ID != "call" || message.ToolCalls[0].Type != "function" || message.ToolCalls[0].Function.Name != "Bash" || !strings.Contains(message.ToolCalls[0].Function.Arguments, "pwd") || message.Reasoning != "check cwd" {
		t.Fatalf("tool call = %#v", message.ToolCalls)
	}
}

func TestCompleteRetriesOneIdleStream(t *testing.T) {
	var attempts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		if attempts.Add(1) == 1 {
			w.(http.Flusher).Flush()
			<-r.Context().Done()
			return
		}
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\ndata: [DONE]\n\n")
	}))
	defer server.Close()
	client := New()
	client.IdleTimeout = 10 * time.Millisecond
	var events []DeltaEvent
	message, err := client.Complete(context.Background(), Request{URL: server.URL, Model: "m", Messages: []any{}}, func(event DeltaEvent) {
		events = append(events, event)
	})
	if err != nil || message.Content != "ok" || attempts.Load() != 2 {
		t.Fatalf("message=%#v err=%v attempts=%d", message, err, attempts.Load())
	}
	if len(events) != 2 || !events[0].Reset || events[1].Content != "ok" {
		t.Fatalf("retry did not reset provisional output: %+v", events)
	}
}

func TestThinkingParamsReachProvider(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
		}
		if body["enable_thinking"] != false || body["reasoning_effort"] != "none" {
			t.Errorf("thinking params were dropped: %#v", body)
		}
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\ndata: [DONE]\n\n")
	}))
	defer server.Close()
	_, err := New().Complete(context.Background(), Request{URL: server.URL, Model: "m", ThinkingParams: map[string]any{"enable_thinking": false, "reasoning_effort": "none"}}, nil)
	if err != nil {
		t.Fatal(err)
	}
}
