package llm

import (
	"context"
	"encoding/json"
	"errors"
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
	message, err := client.Complete(context.Background(), Request{URL: server.URL, Model: "m", APIKey: "key", Messages: []any{map[string]any{"role": "user", "content": "hi"}}}, func(delta DeltaEvent) {
		if delta.Type == "llm:content:delta" {
			deltas = append(deltas, delta.Content)
		}
	})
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

func TestStreamUsageBecomesDurableAssistantField(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request map[string]any
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Error(err)
		}
		options, _ := request["stream_options"].(map[string]any)
		if options["include_usage"] != true {
			t.Errorf("stream options=%v", options)
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\n")
		fmt.Fprint(w, "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":42}}\n\n")
		fmt.Fprint(w, "data: [DONE]\n\n")
	}))
	defer server.Close()
	message, err := New().Complete(context.Background(), Request{URL: server.URL, Model: "m", StreamUsage: true}, nil)
	if err != nil || message.Usage["prompt_tokens"] != float64(42) {
		t.Fatalf("message=%+v err=%v", message, err)
	}
	raw, _ := json.Marshal(message)
	if !strings.Contains(string(raw), `"_usage":{"prompt_tokens":42}`) {
		t.Fatalf("assistant history=%s", raw)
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

func TestCompleteIdentifiesProviderContextOverflow(t *testing.T) {
	for _, tc := range []struct {
		name, body string
		overflow   bool
	}{
		{"code", `{"error":{"code":"context_length_exceeded","message":"too many tokens"}}`, true},
		{"message", `{"error":{"message":"Maximum context length exceeded"}}`, true},
		{"other bad request", `{"error":{"message":"invalid tool schema"}}`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(http.StatusBadRequest)
				fmt.Fprint(w, tc.body)
			}))
			defer server.Close()
			_, err := New().Complete(context.Background(), Request{URL: server.URL, Model: "m"}, nil)
			if errors.Is(err, ErrContextLengthExceeded) != tc.overflow {
				t.Fatalf("overflow=%v err=%v", tc.overflow, err)
			}
		})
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
