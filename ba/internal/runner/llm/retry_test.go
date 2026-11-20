package llm

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestCompleteRetriesTransientHTTPFailures(t *testing.T) {
	for _, status := range []int{429, 500, 502, 503, 504} {
		t.Run(fmt.Sprint(status), func(t *testing.T) {
			var attempts atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				if attempts.Add(1) == 1 {
					w.WriteHeader(status)
					if status >= 500 {
						fmt.Fprint(w, `{"error":{"code":"authentication_error","message":"authentication service unavailable"}}`)
					} else {
						fmt.Fprint(w, `{"error":{"message":"rate limit"}}`)
					}
					return
				}
				fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"recovered\"}}]}\n\ndata: [DONE]\n\n")
			}))
			defer server.Close()
			resets := 0
			message, err := New().Complete(context.Background(), Request{URL: server.URL, Model: "m"}, func(delta DeltaEvent) {
				if delta.Reset {
					resets++
				}
			})
			if err != nil || message.Content != "recovered" || attempts.Load() != 2 || resets != 1 {
				t.Fatalf("message=%+v err=%v attempts=%d resets=%d", message, err, attempts.Load(), resets)
			}
		})
	}
}

func TestCompleteDoesNotRetryPermanentHTTPFailures(t *testing.T) {
	for _, tc := range []struct {
		name, body string
		status     int
	}{
		{"bad request", `{"error":{"message":"invalid schema"}}`, 400},
		{"context overflow", `{"error":{"code":"context_length_exceeded"}}`, 400},
		{"unauthorized", `{"error":{"message":"unauthorized"}}`, 401},
		{"forbidden", `{}`, 403},
		{"billing", `{}`, 402},
		{"model", `{}`, 404},
		{"unprocessable", `{}`, 422},
		{"quota", `{"error":{"message":"quota exceeded"}}`, 429},
		{"balance", `{"error":{"message":"insufficient balance"}}`, 429},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var attempts atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				attempts.Add(1)
				w.WriteHeader(tc.status)
				fmt.Fprint(w, tc.body)
			}))
			defer server.Close()
			_, err := New().Complete(context.Background(), Request{URL: server.URL, Model: "m"}, func(delta DeltaEvent) {
				t.Errorf("permanent failure emitted delta: %+v", delta)
			})
			if err == nil || attempts.Load() != 1 {
				t.Fatalf("err=%v attempts=%d", err, attempts.Load())
			}
			if tc.name == "context overflow" && !errors.Is(err, ErrContextLengthExceeded) {
				t.Fatalf("lost overflow classification: %v", err)
			}
		})
	}
}

func TestCompleteSharesRetryBudgetAndResetsPartialStreams(t *testing.T) {
	for _, exhausted := range []bool{false, true} {
		t.Run(fmt.Sprintf("exhausted=%v", exhausted), func(t *testing.T) {
			var mu sync.Mutex
			var times []time.Time
			var bodies []string
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				mu.Lock()
				times = append(times, time.Now())
				attempt := len(times)
				body, _ := io.ReadAll(r.Body)
				bodies = append(bodies, string(body))
				mu.Unlock()
				if r.Header.Get("Authorization") != "Bearer key" || r.Header.Get("X-Session-ID") != "session" {
					t.Error("retry lost credentials/session affinity")
				}
				switch attempt {
				case 1:
					w.WriteHeader(http.StatusTooManyRequests)
				case 2:
					conn, _, err := w.(http.Hijacker).Hijack()
					if err != nil {
						t.Error(err)
						return
					}
					_ = conn.Close()
				default:
					value := fmt.Sprintf("attempt-%d", attempt)
					fmt.Fprintf(w, "data: {\"choices\":[{\"delta\":{\"content\":%q,\"reasoning\":%q,\"tool_calls\":[{\"index\":0,\"id\":%q,\"function\":{\"name\":\"Write\",\"arguments\":\"{}\"}}]}}]}\n\n", value, value, value)
					if attempt == 4 && !exhausted {
						fmt.Fprint(w, "data: [DONE]\n\n")
					}
				}
			}))
			defer server.Close()
			var sequence []string
			message, err := New().Complete(context.Background(), Request{URL: server.URL, Model: "m", APIKey: "key", Headers: map[string]string{"X-Session-ID": "session"}}, func(delta DeltaEvent) {
				if delta.Reset {
					sequence = append(sequence, "reset")
				} else if delta.Type == "llm:content:delta" {
					sequence = append(sequence, delta.Content)
				}
			})
			mu.Lock()
			defer mu.Unlock()
			if (err != nil) != exhausted || len(times) != 4 {
				t.Fatalf("err=%v attempts=%d", err, len(times))
			}
			if message.Content != "attempt-4" || message.Reasoning != "attempt-4" || len(message.ToolCalls) != 1 || message.ToolCalls[0].ID != "attempt-4" || len(message.Blocks) != 3 {
				t.Fatalf("abandoned partial survived: %+v", message)
			}
			if !reflect.DeepEqual(sequence, []string{"reset", "reset", "attempt-3", "reset", "attempt-4"}) {
				t.Fatalf("reset/output sequence=%v", sequence)
			}
			for index := 1; index < len(times); index++ {
				if elapsed := times[index].Sub(times[index-1]); elapsed < time.Second*time.Duration(1<<(index-1)) {
					t.Fatalf("attempt %d retried too soon: %s", index+1, elapsed)
				}
				if bodies[index] != bodies[0] {
					t.Fatal("retry replayed/mutated request history")
				}
			}
			if message.FirstTokenMS == nil || *message.FirstTokenMS < 7000 || message.DurationMS == nil || *message.DurationMS < 7000 {
				t.Fatalf("retry wait missing from logical request timing: %+v", message)
			}
		})
	}
}

func TestCompleteCancelsDuringRetryBackoff(t *testing.T) {
	var attempts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		attempts.Add(1)
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"visible partial\"}}]}\n\n")
	}))
	defer server.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 150*time.Millisecond)
	defer cancel()
	resets := 0
	message, err := New().Complete(ctx, Request{URL: server.URL, Model: "m"}, func(delta DeltaEvent) {
		if delta.Reset {
			resets++
		}
	})
	if !errors.Is(err, context.DeadlineExceeded) || attempts.Load() != 1 || resets != 0 || message.Content != "visible partial" {
		t.Fatalf("cancellation lost visible partial or retried: message=%+v err=%v attempts=%d resets=%d", message, err, attempts.Load(), resets)
	}
}

func TestCompleteDoesNotRetryMalformedStream(t *testing.T) {
	for _, malformed := range []string{"broken-json", "{bad-json", `{"choices":broken}`} {
		t.Run(malformed, func(t *testing.T) {
			var attempts atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				attempts.Add(1)
				fmt.Fprintf(w, "data: %s\n\n", malformed)
			}))
			defer server.Close()
			_, err := New().Complete(context.Background(), Request{URL: server.URL, Model: "m"}, nil)
			if err == nil || !strings.Contains(err.Error(), "invalid LLM stream frame") || attempts.Load() != 1 {
				t.Fatalf("malformed=%q err=%v attempts=%d", malformed, err, attempts.Load())
			}
		})
	}
}

func TestIsTruncatedStreamFrameCoversEveryPrefixCut(t *testing.T) {
	valid := `{"id":"chatcmpl-1","choices":[{"index":0,"delta":{"content":"你好\\n\"世界\"","reasoning_content":"核对日程","tool_calls":[{"index":0,"id":"call_publish","type":"function","function":{"name":"send_user_message","arguments":"{\"content\":\"已完成审批查询\"}"}}]},"finish_reason":null}],"usage":{"prompt_tokens":12,"completion_tokens":5}}`
	for cut := 1; cut < len(valid); cut++ {
		prefix := strings.TrimSpace(valid[:cut])
		if prefix == "" {
			continue
		}
		var probe map[string]any
		err := json.Unmarshal([]byte(prefix), &probe)
		if err == nil {
			continue
		}
		if !isTruncatedStreamFrame(prefix, err) {
			t.Fatalf("cut=%d prefix=%q err=%v was not classified as truncated", cut, prefix, err)
		}
	}
	for _, malformed := range []string{"broken-json", "{bad-json", `{"choices":broken}`, `{"choices":[1,]}`, "{b"} {
		var probe map[string]any
		err := json.Unmarshal([]byte(malformed), &probe)
		if err == nil || isTruncatedStreamFrame(malformed, err) {
			t.Fatalf("malformed=%q err=%v falsely classified as truncated", malformed, err)
		}
	}
}

func TestCompleteRetriesTruncatedStreamFrameAndResetsPartialOutput(t *testing.T) {
	var attempts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		if attempts.Add(1) == 1 {
			fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"半截旧内容\",\"tool_calls\":[{\"index\":0,\"id\":\"call_abandoned\",\"type\":\"function\",\"function\":{\"name\":\"send_user_message\",\"arguments\":\"{\\\"content\\\":\"}}]}}]}\n\n")
			fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"\\\"待办\"}}")
			return
		}
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"最终回复\",\"tool_calls\":[{\"index\":0,\"id\":\"call_final\",\"type\":\"function\",\"function\":{\"name\":\"send_user_message\",\"arguments\":\"{\\\"content\\\":\\\"今日无待办\\\"}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\ndata: [DONE]\n\n")
	}))
	defer server.Close()

	var events []DeltaEvent
	message, err := New().Complete(context.Background(), Request{URL: server.URL, Model: "z-ai/glm-5"}, func(delta DeltaEvent) {
		events = append(events, delta)
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if attempts.Load() != 2 {
		t.Fatalf("attempts=%d, want 2", attempts.Load())
	}
	if message.Content != "最终回复" || len(message.ToolCalls) != 1 || message.ToolCalls[0].ID != "call_final" || message.ToolCalls[0].Function.Arguments != `{"content":"今日无待办"}` {
		t.Fatalf("unexpected final message: %+v", message)
	}
	resets := 0
	var postResetText strings.Builder
	var postResetToolIDs []string
	for _, ev := range events {
		if ev.Reset {
			resets++
			postResetText.Reset()
			postResetToolIDs = nil
			continue
		}
		if ev.Type == "llm:content:delta" {
			postResetText.WriteString(ev.Content)
		}
		if ev.Type == "llm:tool_call:created" {
			postResetToolIDs = append(postResetToolIDs, ev.ID)
		}
	}
	if resets != 1 || postResetText.String() != "最终回复" || !reflect.DeepEqual(postResetToolIDs, []string{"call_final"}) {
		t.Fatalf("stream reset did not cleanly discard truncated attempt: resets=%d text=%q tools=%v events=%+v", resets, postResetText.String(), postResetToolIDs, events)
	}
}

func TestCompleteTruncatedStreamFrameExhaustsRetryBudgetAndReturnsExplicitError(t *testing.T) {
	var attempts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		n := attempts.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintf(w, "data: {\"choices\":[{\"delta\":{\"content\":\"partial-%d\"}}]}\n\n", n)
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"cut\n\n")
	}))
	defer server.Close()

	resets := 0
	message, err := New().Complete(context.Background(), Request{URL: server.URL, Model: "z-ai/glm-5"}, func(delta DeltaEvent) {
		if delta.Reset {
			resets++
		}
	})
	if err == nil || !strings.Contains(err.Error(), "invalid LLM stream frame: unexpected end of JSON input") {
		t.Fatalf("expected explicit invalid LLM stream frame error, got: %v", err)
	}
	if attempts.Load() != 4 || resets != 3 {
		t.Fatalf("attempts=%d resets=%d, want attempts=4 resets=3", attempts.Load(), resets)
	}
	if message.Content != "partial-4" {
		t.Fatalf("expected only final attempt partial message, got: %+v", message)
	}
}

func TestCompleteDoesNotRetryCancelledOrSemanticStreamErrors(t *testing.T) {
	t.Run("cancel-during-truncated-stream", func(t *testing.T) {
		var attempts atomic.Int32
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			attempts.Add(1)
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"visible\"}}]}\n\n")
			w.(http.Flusher).Flush()
			<-r.Context().Done()
			fmt.Fprint(w, "data: {\"choices\":[{\"delta\":")
		}))
		defer server.Close()
		resets := 0
		message, err := New().Complete(ctx, Request{URL: server.URL, Model: "m"}, func(delta DeltaEvent) {
			if delta.Reset {
				resets++
			}
			if delta.Type == "llm:content:delta" {
				cancel()
			}
		})
		if !errors.Is(err, context.Canceled) || attempts.Load() != 1 || resets != 0 || message.Content != "visible" {
			t.Fatalf("cancelled stream retried or lost partial: message=%+v err=%v attempts=%d resets=%d", message, err, attempts.Load(), resets)
		}
	})

	t.Run("sse-context-length-exceeded", func(t *testing.T) {
		var attempts atomic.Int32
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			attempts.Add(1)
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprint(w, "data: {\"error\":{\"type\":\"invalid_request_error\",\"code\":\"context_length_exceeded\",\"message\":\"maximum context length exceeded\"}}\n\n")
		}))
		defer server.Close()
		_, err := New().Complete(context.Background(), Request{URL: server.URL, Model: "m"}, nil)
		if !errors.Is(err, ErrContextLengthExceeded) || attempts.Load() != 1 {
			t.Fatalf("err=%v attempts=%d, want ErrContextLengthExceeded and 1 attempt", err, attempts.Load())
		}
	})
}

func TestCompletePreservesProviderCompletionForms(t *testing.T) {
	for _, end := range []string{"stop", "length", "tool_calls", "done"} {
		t.Run(end, func(t *testing.T) {
			var attempts atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				attempts.Add(1)
				fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"complete\"}}]}\n\n")
				if end == "done" {
					fmt.Fprint(w, "data: [DONE]\n\n")
				} else {
					fmt.Fprintf(w, "data: {\"choices\":[{\"delta\":{},\"finish_reason\":%q}]}\n\n", end)
					fmt.Fprint(w, "data: {\"choices\":[],\"usage\":{\"completion_tokens\":1}}\n\n")
				}
			}))
			defer server.Close()
			message, err := New().Complete(context.Background(), Request{URL: server.URL, Model: "m"}, nil)
			if err != nil || message.Content != "complete" || attempts.Load() != 1 {
				t.Fatalf("message=%+v err=%v attempts=%d", message, err, attempts.Load())
			}
			if end != "done" && message.Usage["completion_tokens"] != float64(1) {
				t.Fatalf("lost trailing usage: %+v", message)
			}
		})
	}
}

func TestCompleteRetriesRequestTimeoutAndTruncatedBody(t *testing.T) {
	for _, failure := range []string{"timeout", "truncated body"} {
		t.Run(failure, func(t *testing.T) {
			var attempts atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_, _ = io.Copy(io.Discard, r.Body)
				if attempts.Add(1) == 1 {
					if failure == "timeout" {
						<-r.Context().Done()
					} else {
						w.Header().Set("Content-Length", "10000")
						fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"abandoned\"}}]}\n\n")
					}
					return
				}
				fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"recovered\"}}]}\n\ndata: [DONE]\n\n")
			}))
			defer server.Close()
			client := New()
			client.HTTP.Timeout = 100 * time.Millisecond
			message, err := client.Complete(context.Background(), Request{URL: server.URL, Model: "m"}, nil)
			if err != nil || message.Content != "recovered" || attempts.Load() != 2 {
				t.Fatalf("message=%+v err=%v attempts=%d", message, err, attempts.Load())
			}
		})
	}
}

func TestCompleteDoesNotRetryUntrustedTLSOrInvalidURL(t *testing.T) {
	var connections atomic.Int32
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("untrusted TLS must not reach the provider")
	}))
	server.Config.ErrorLog = log.New(io.Discard, "", 0)
	server.Config.ConnState = func(_ net.Conn, state http.ConnState) {
		if state == http.StateNew {
			connections.Add(1)
		}
	}
	server.StartTLS()
	defer server.Close()
	for _, url := range []string{server.URL, "unsupported://example.invalid"} {
		_, err := New().Complete(context.Background(), Request{URL: url, Model: "m"}, func(delta DeltaEvent) {
			t.Errorf("invalid transport emitted delta: %+v", delta)
		})
		if err == nil {
			t.Fatal("invalid transport succeeded")
		}
	}
	if connections.Load() != 1 {
		t.Fatalf("retried TLS failure: connections=%d", connections.Load())
	}
}
