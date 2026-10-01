package llm

import (
	"context"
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
					fmt.Fprint(w, `{"error":{"message":"temporarily unavailable"}}`)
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
		{"authentication before status", `{"error":{"code":"authentication_error"}}`, 500},
		{"model before status", `{"error":{"code":"model_not_found"}}`, 503},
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
					// A real connection loss before headers, not a fake transport.
					conn, _, err := w.(http.Hijacker).Hijack()
					if err != nil {
						t.Error(err)
						return
					}
					_ = conn.Close()
				default:
					// Attempt 3 exposes text, reasoning and a complete tool call,
					// then the HTTP body ends before DONE. None may survive retry.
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
	var attempts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		attempts.Add(1)
		fmt.Fprint(w, "data: broken-json\n\n")
	}))
	defer server.Close()
	_, err := New().Complete(context.Background(), Request{URL: server.URL, Model: "m"}, nil)
	if err == nil || !strings.Contains(err.Error(), "invalid LLM stream frame") || attempts.Load() != 1 {
		t.Fatalf("err=%v attempts=%d", err, attempts.Load())
	}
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
