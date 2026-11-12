package llm

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"sync"
	"testing"
)

const regularCompletion = `{"choices":[{"message":{"role":"assistant","content":"完成","reasoning":"check","reasoning_details":[{"type":"reasoning.encrypted","data":"opaque","signature":"signed","unknown":"kept"}],"tool_calls":[{"id":"call-1","type":"function","function":{"name":"Read","arguments":"{\"path\":\"a\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}`

func TestNonStreamFallbackPreservesResponseAndAttemptRecords(t *testing.T) {
	for _, kind := range []string{"json", "json-no-header", "sse-error", "http-error"} {
		t.Run(kind, func(t *testing.T) {
			t.Parallel()
			var mu sync.Mutex
			var bodies []map[string]any
			var ids []string
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var body map[string]any
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Error(err)
				}
				mu.Lock()
				bodies = append(bodies, body)
				ids = append(ids, r.Header.Get("X-Client-Request-ID"))
				count := len(bodies)
				mu.Unlock()
				if count == 1 {
					switch kind {
					case "json":
						w.Header().Set("Content-Type", "application/json")
						fmt.Fprint(w, regularCompletion)
					case "json-no-header":
						fmt.Fprint(w, " \n"+regularCompletion)
					case "sse-error":
						w.Header().Set("Content-Type", "text/event-stream")
						fmt.Fprint(w, "data: {\"error\":{\"message\":\"Provider returned an empty response\"}}\n\n")
					case "http-error":
						w.WriteHeader(502)
						fmt.Fprint(w, `{"error":{"message":"Provider returned an empty response"}}`)
					}
					return
				}
				if body["stream"] != false {
					w.WriteHeader(400)
					fmt.Fprint(w, `{"error":{"message":"expected non-stream retry"}}`)
					return
				}
				if _, exists := body["stream_options"]; exists {
					t.Error("stream_options retained on non-stream request")
				}
				if r.Header.Get("Accept") != "application/json" {
					t.Errorf("Accept=%q", r.Header.Get("Accept"))
				}
				w.Header().Set("Content-Type", "application/json")
				fmt.Fprint(w, regularCompletion)
			}))
			defer server.Close()
			client := New()
			var attempts []Attempt
			client.Observe = func(_ context.Context, attempt Attempt) error { attempts = append(attempts, attempt); return nil }
			ctx := WithCallIdentity(context.Background(), CallIdentity{SessionID: "s", UserID: "u", RunID: "r", LoopName: "root", Source: "sdk"})
			var deltas []DeltaEvent
			message, err := client.Complete(ctx, Request{URL: server.URL, Model: "m", StreamUsage: true}, func(delta DeltaEvent) { deltas = append(deltas, delta) })
			if err != nil {
				t.Fatal(err)
			}
			if message.Content != "完成" || message.Reasoning != "check" || len(message.ReasoningDetails) != 1 || message.ReasoningDetails[0]["unknown"] != "kept" || len(message.ToolCalls) != 1 || message.ToolCalls[0].Function.Arguments != `{"path":"a"}` || message.Usage["total_tokens"] != float64(5) {
				t.Fatalf("message=%+v", message)
			}
			kinds := []string{}
			for _, block := range message.Blocks {
				kinds = append(kinds, block["type"].(string))
			}
			if !reflect.DeepEqual(kinds, []string{"thinking", "text", "tool_call"}) {
				t.Fatalf("blocks=%v", message.Blocks)
			}
			if len(deltas) != 5 || !deltas[0].Reset || deltas[1].Type != "llm:thinking:delta" || deltas[2].Content != "完成" || deltas[3].ID != "call-1" || deltas[4].ArgumentsDelta != `{"path":"a"}` {
				t.Fatalf("deltas=%+v", deltas)
			}
			if len(bodies) != 2 || bodies[0]["stream"] != true || ids[0] == "" || ids[0] == ids[1] {
				t.Fatalf("bodies=%v ids=%v", bodies, ids)
			}
			if len(attempts) != 2 || attempts[0].Error == "" || attempts[1].Error != "" || attempts[1].Response.FinishReason != "tool_calls" || attempts[1].Response.ContentLen != 2 || attempts[1].Source != "sdk" {
				t.Fatalf("attempts=%+v", attempts)
			}
			if (kind == "json" || kind == "json-no-header") && (attempts[0].Response == nil || attempts[0].Response.Usage["total_tokens"] != float64(5) || attempts[0].Response.ContentLen != 2) {
				t.Fatalf("initial JSON attempt lost observed usage: %+v", attempts[0])
			}
			var captured map[string]any
			if err := json.Unmarshal(attempts[1].RequestBody, &captured); err != nil || captured["stream"] != false {
				t.Fatalf("captured=%s err=%v", attempts[1].RequestBody, err)
			}
		})
	}
}

func TestNonStreamFallbackStopsOnPermanentFailureAndCancellation(t *testing.T) {
	for _, kind := range []string{"other-error", "fallback-error", "cancel-before-fallback"} {
		t.Run(kind, func(t *testing.T) {
			calls := 0
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls++
				if kind == "other-error" || calls > 1 {
					w.WriteHeader(400)
					fmt.Fprint(w, `{"error":{"message":"invalid schema"}}`)
					return
				}
				w.Header().Set("Content-Type", "application/json")
				fmt.Fprint(w, regularCompletion)
			}))
			defer server.Close()
			client := New()
			if kind == "cancel-before-fallback" {
				client.Observe = func(context.Context, Attempt) error { cancel(); return nil }
			}
			ctx = WithCallIdentity(ctx, CallIdentity{SessionID: "s"})
			message, err := client.Complete(ctx, Request{URL: server.URL, Model: "m"}, nil)
			if err == nil || (kind != "cancel-before-fallback" && (message.Content != "" || len(message.ToolCalls) != 0)) {
				t.Fatalf("message=%+v err=%v", message, err)
			}
			expected := 1
			if kind == "fallback-error" {
				expected = 2
			}
			if calls != expected {
				t.Fatalf("calls=%d expected=%d", calls, expected)
			}
			if kind == "cancel-before-fallback" && !errors.Is(err, context.Canceled) {
				t.Fatal(err)
			}
		})
	}
}

func TestNonStreamExplicitConfigurationAndFallbackOverrides(t *testing.T) {
	for _, explicit := range []bool{true, false} {
		t.Run(fmt.Sprint(explicit), func(t *testing.T) {
			calls := 0
			extra := map[string]any{"custom": "retained", "stream_options": map[string]any{"vendor_option": true}}
			if explicit {
				extra["stream"] = false
			}
			endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var body map[string]any
				_ = json.NewDecoder(r.Body).Decode(&body)
				calls++
				if body["custom"] != "retained" || !reflect.DeepEqual(body["stream_options"], extra["stream_options"]) {
					t.Errorf("administrator override lost: %v", body)
				}
				if !explicit && calls == 1 {
					w.Header().Set("Content-Type", "text/event-stream")
					fmt.Fprint(w, "data: {\"error\":{\"message\":\"Provider returned an empty response\"}}\n\n")
					return
				}
				if body["stream"] != false {
					t.Errorf("stream=%v", body["stream"])
				}
				w.Header().Set("Content-Type", "application/json")
				fmt.Fprint(w, regularCompletion)
			}))
			defer endpoint.Close()
			result, err := New().Complete(context.Background(), Request{URL: endpoint.URL, Model: "m", StreamUsage: true, ExtraBody: extra}, nil)
			want := 2
			if explicit {
				want = 1
			}
			if err != nil || result.Content != "完成" || calls != want {
				t.Fatalf("result=%+v err=%v calls=%d", result, err, calls)
			}
		})
	}
}

func TestNonStreamFallbackSharesTotalRetryBudget(t *testing.T) {
	for _, outputField := range []string{"max_tokens", "max_completion_tokens"} {
		t.Run(outputField, func(t *testing.T) {
			outputBudget := 65536
			calls := 0
			var observations []Attempt
			endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var body map[string]any
				_ = json.NewDecoder(r.Body).Decode(&body)
				calls++
				if body[outputField] != float64(outputBudget) {
					t.Errorf("attempt %d lost output budget: %v", calls, body)
				}
				switch calls {
				case 1:
					w.Header().Set("Content-Type", "application/json")
					fmt.Fprint(w, regularCompletion)
				case 2:
					w.WriteHeader(400)
					fmt.Fprint(w, `{"error":{"message":"unsupported reasoning level; valid levels: medium"}}`)
				default:
					if body["stream"] != false || body["reasoning_effort"] != "medium" {
						t.Errorf("retry policy=%v", body)
					}
					if calls == 3 {
						fmt.Fprint(w, `{"error":{"message":"rate limit reached"}}`)
					} else {
						w.WriteHeader(503)
						fmt.Fprint(w, `{"error":{"message":"temporarily unavailable"}}`)
					}
				}
			}))
			defer endpoint.Close()
			client := New()
			client.Observe = func(_ context.Context, attempt Attempt) error {
				observations = append(observations, attempt)
				return nil
			}
			ctx := WithCallIdentity(context.Background(), CallIdentity{SessionID: "s"})
			_, err := client.Complete(ctx, Request{URL: endpoint.URL, Model: "m", MaxTokens: &outputBudget, MaxTokensField: outputField, ThinkingParams: map[string]any{"reasoning_effort": "high"}, ReasoningFallbacks: []ReasoningFallback{{Value: "medium", ThinkingParams: map[string]any{"reasoning_effort": "medium"}}}}, nil)
			if err == nil || calls != 4 || len(observations) != 4 {
				t.Fatalf("calls=%d observations=%d err=%v", calls, len(observations), err)
			}
			for index, attempt := range observations {
				if attempt.DecisionTrace["provider_attempt"] != index+1 {
					t.Fatalf("attempt=%+v", attempt)
				}
			}
		})
	}
}

func TestNonStreamInvalidEmptyAndCancelledResponses(t *testing.T) {
	for _, kind := range []string{"invalid-json", "unknown-envelope", "empty-error", "reasoning-only", "cancel-during-json"} {
		t.Run(kind, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			calls := 0
			endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls++
				w.Header().Set("Content-Type", "application/json")
				if calls == 1 {
					fmt.Fprint(w, regularCompletion)
					return
				}
				switch kind {
				case "invalid-json":
					fmt.Fprint(w, `{"choices":broken}`)
				case "unknown-envelope":
					fmt.Fprint(w, `{"data":"unknown"}`)
				case "empty-error":
					fmt.Fprint(w, `{"error":{"message":"provider returned an empty response"}}`)
				case "reasoning-only":
					fmt.Fprint(w, `{"choices":[{"message":{"reasoning":"secret thought"},"finish_reason":"stop"}]}`)
				case "cancel-during-json":
					fmt.Fprint(w, `{"choices":[`)
					w.(http.Flusher).Flush()
					cancel()
					<-r.Context().Done()
				}
			}))
			defer endpoint.Close()
			client := New()
			if kind == "reasoning-only" {
				client.Observe = func(_ context.Context, attempt Attempt) error {
					if attempt.DecisionTrace["provider_attempt"] == 2 {
						cancel()
					}
					return nil
				}
			}
			ctx = WithCallIdentity(ctx, CallIdentity{SessionID: "s"})
			var deltas []DeltaEvent
			result, err := client.Complete(ctx, Request{URL: endpoint.URL, Model: "m"}, func(event DeltaEvent) { deltas = append(deltas, event) })
			if err == nil || calls != 2 || result.Content != "" || len(result.ToolCalls) != 0 || len(deltas) != 1 || !deltas[0].Reset {
				t.Fatalf("calls=%d result=%+v err=%v deltas=%+v", calls, result, err, deltas)
			}
			if kind == "cancel-during-json" && !errors.Is(err, context.Canceled) {
				t.Fatal(err)
			}
		})
	}
}

func TestNonStreamFallbackDoesNotChangeOrdinaryEmptyStreamRetries(t *testing.T) {
	calls := 0
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		calls++
		if body["stream"] != true {
			t.Errorf("ordinary empty stream changed mode: %v", body)
		}
		w.Header().Set("Content-Type", "text/event-stream")
		content := ""
		if calls > 1 {
			content = "ok"
		}
		fmt.Fprintf(w, "data: {\"choices\":[{\"delta\":{\"content\":%q},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n", content)
	}))
	defer endpoint.Close()
	result, err := New().Complete(context.Background(), Request{URL: endpoint.URL, Model: "m"}, nil)
	if err != nil || calls != 2 || result.Content != "ok" {
		t.Fatalf("calls=%d result=%+v err=%v", calls, result, err)
	}
}
