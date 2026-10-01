package llm

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestTransportPolicyTLSIsolationAndReuse(t *testing.T) {
	var requests atomic.Int32
	var mu sync.Mutex
	connections := map[string]bool{}
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.ProtoMajor != 2 {
			t.Errorf("provider HTTP/2 disabled: %s", r.Proto)
		}
		_, _ = io.Copy(io.Discard, r.Body)
		requests.Add(1)
		mu.Lock()
		connections[r.RemoteAddr] = true
		mu.Unlock()
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\ndata: [DONE]\n\n")
	}))
	server.Config.ErrorLog = log.New(io.Discard, "", 0)
	server.EnableHTTP2 = true
	server.StartTLS()
	defer server.Close()
	client := New()
	defer client.HTTP.CloseIdleConnections()
	transport := client.HTTP.Transport.(*http.Transport)
	originalTLS := &tls.Config{MinVersion: tls.VersionTLS12}
	transport.TLSClientConfig = originalTLS
	verify, skip := true, false
	for _, policy := range []*bool{nil, &skip, &skip, &verify, nil} {
		message, err := client.Complete(context.Background(), Request{URL: server.URL, Model: "m", VerifyTLS: policy}, nil)
		if policy == &skip {
			if err != nil || message.Content != "ok" {
				t.Fatalf("explicit false failed: message=%+v err=%v", message, err)
			}
		} else if err == nil {
			t.Fatal("default/true accepted an untrusted TLS certificate")
		}
	}
	mu.Lock()
	count := len(connections)
	mu.Unlock()
	if requests.Load() != 2 || count != 1 {
		t.Fatalf("TLS opt-out did not reuse connections: requests=%d connections=%d", requests.Load(), count)
	}
	var workers sync.WaitGroup
	for i := 0; i < 12; i++ {
		workers.Add(1)
		go func(i int) {
			defer workers.Done()
			policy := &verify
			if i%2 == 0 {
				policy = &skip
			}
			_, err := client.Complete(context.Background(), Request{URL: server.URL, Model: "m", VerifyTLS: policy}, nil)
			if (err == nil) != (i%2 == 0) {
				t.Errorf("concurrent TLS policy crossed requests: verify=%v err=%v", *policy, err)
			}
		}(i)
	}
	workers.Wait()
	if requests.Load() != 8 || transport.TLSClientConfig != originalTLS || originalTLS.InsecureSkipVerify {
		t.Fatalf("TLS policy mutated shared transport: requests=%d tls=%+v", requests.Load(), transport.TLSClientConfig)
	}
}

type policyRoundTripper func(*http.Request) (*http.Response, error)

func (f policyRoundTripper) RoundTrip(request *http.Request) (*http.Response, error) {
	return f(request)
}

func policyResponse(body string) *http.Response {
	return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(body))}
}

func TestTransportPolicyDefaultAttemptDeadline(t *testing.T) {
	client := New()
	client.HTTP.Transport = policyRoundTripper(func(r *http.Request) (*http.Response, error) {
		deadline, ok := r.Context().Deadline()
		remaining := time.Until(deadline)
		if !ok || remaining <= 299*time.Second || remaining > 300*time.Second {
			t.Errorf("default request deadline=%v remaining=%v", ok, remaining)
		}
		return policyResponse("data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\ndata: [DONE]\n\n"), nil
	})
	if _, err := client.Complete(context.Background(), Request{URL: "http://provider.invalid", Model: "m"}, nil); err != nil {
		t.Fatal(err)
	}
}

func TestTransportPolicyFreshDeadlinePerAttempt(t *testing.T) {
	client := New()
	attempts, resets := 0, 0
	var previous context.Context
	client.HTTP.Transport = policyRoundTripper(func(r *http.Request) (*http.Response, error) {
		attempts++
		deadline, ok := r.Context().Deadline()
		if !ok {
			return nil, errors.New("attempt has no request deadline")
		}
		if time.Until(deadline) <= 0 || time.Until(deadline) > 50*time.Millisecond {
			t.Errorf("attempt %d did not receive a fresh deadline: %v", attempts, time.Until(deadline))
		}
		if attempts == 1 {
			previous = r.Context()
			<-r.Context().Done()
			return nil, r.Context().Err()
		}
		if previous.Err() == nil || r.Context().Err() != nil {
			t.Errorf("attempt context lifetime leaked: previous=%v current=%v", previous.Err(), r.Context().Err())
		}
		return policyResponse("data: {\"choices\":[{\"delta\":{\"content\":\"recovered\"}}]}\n\ndata: [DONE]\n\n"), nil
	})
	message, err := client.Complete(context.Background(), Request{URL: "http://provider.invalid", Model: "m", RequestTimeout: 50 * time.Millisecond}, func(delta DeltaEvent) {
		if delta.Reset {
			resets++
		}
	})
	if err != nil || message.Content != "recovered" || attempts != 2 || resets != 1 {
		t.Fatalf("message=%+v err=%v attempts=%d resets=%d", message, err, attempts, resets)
	}
}

func TestTransportPolicyDeadlineCancelsSSEBodyWithoutReplayingTools(t *testing.T) {
	var attempts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		if attempts.Add(1) == 1 {
			fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"abandoned\",\"tool_calls\":[{\"index\":0,\"id\":\"abandoned\",\"function\":{\"name\":\"Write\",\"arguments\":\"{}\"}}]}}]}\n\n")
			w.(http.Flusher).Flush()
			<-r.Context().Done()
			return
		}
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"recovered\",\"tool_calls\":[{\"index\":0,\"id\":\"only-final\",\"function\":{\"name\":\"Write\",\"arguments\":\"{}\"}}]}}]}\n\ndata: [DONE]\n\n")
	}))
	defer server.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	resets := 0
	message, err := New().Complete(ctx, Request{URL: server.URL, Model: "m", RequestTimeout: 50 * time.Millisecond}, func(delta DeltaEvent) {
		if delta.Reset {
			resets++
		}
	})
	if err != nil || attempts.Load() != 2 || resets != 1 || message.Content != "recovered" || len(message.ToolCalls) != 1 || message.ToolCalls[0].ID != "only-final" || len(message.Blocks) != 2 {
		t.Fatalf("message=%+v err=%v attempts=%d resets=%d", message, err, attempts.Load(), resets)
	}
}

func TestTransportPolicyParentCancellationNeverRetries(t *testing.T) {
	for _, deadline := range []bool{false, true} {
		t.Run(fmt.Sprintf("deadline=%v", deadline), func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			if deadline {
				cancel()
				ctx, cancel = context.WithTimeout(context.Background(), 20*time.Millisecond)
			}
			defer cancel()
			client := New()
			attempts := 0
			client.HTTP.Transport = policyRoundTripper(func(r *http.Request) (*http.Response, error) {
				attempts++
				if !deadline {
					cancel()
				}
				<-r.Context().Done()
				return nil, r.Context().Err()
			})
			_, err := client.Complete(ctx, Request{URL: "http://provider.invalid", Model: "m", RequestTimeout: time.Second}, func(delta DeltaEvent) {
				t.Errorf("parent cancellation emitted delta: %+v", delta)
			})
			if !errors.Is(err, ctx.Err()) || attempts != 1 {
				t.Fatalf("err=%v parent=%v attempts=%d", err, ctx.Err(), attempts)
			}
		})
	}
}

func TestTransportPolicyCompletedEmptyRetries(t *testing.T) {
	for _, tc := range []struct{ name, model, body string }{
		{"done", "m", "data: [DONE]\n\n"},
		{"finish", "m", "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n"},
		{"usage", "m", "data: {\"choices\":[],\"usage\":{\"completion_tokens\":1}}\n\ndata: [DONE]\n\n"},
		{"reasoning", "m", "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"abandoned\"}}]}\n\ndata: [DONE]\n\n"},
		{"structured-reasoning", "m", "data: {\"choices\":[{\"delta\":{\"reasoning_details\":[{\"type\":\"reasoning.text\",\"text\":\"abandoned\"}]}}]}\n\ndata: [DONE]\n\n"},
		{"encrypted-reasoning", "m", "data: {\"choices\":[{\"delta\":{\"reasoning_details\":[{\"type\":\"reasoning.encrypted\",\"data\":\"opaque\"}]}}]}\n\ndata: [DONE]\n\n"},
		{"qwen-reasoning-tools", "qwen3.5", "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"<tool_call><function=Write><parameter=content>abandoned</parameter></function></tool_call>\"}}]}\n\ndata: [DONE]\n\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			client := New()
			attempts, resets := 0, 0
			client.HTTP.Transport = policyRoundTripper(func(r *http.Request) (*http.Response, error) {
				attempts++
				if attempts == 1 {
					return policyResponse(tc.body), nil
				}
				return policyResponse("data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"only-final\",\"function\":{\"name\":\"Write\",\"arguments\":\"{}\"}}]}}]}\n\ndata: [DONE]\n\n"), nil
			})
			message, err := client.Complete(context.Background(), Request{URL: "http://provider.invalid", Model: tc.model}, func(delta DeltaEvent) {
				if delta.Reset {
					resets++
				}
			})
			if err != nil || attempts != 2 || resets != 1 || len(message.ToolCalls) != 1 || message.ToolCalls[0].ID != "only-final" || message.Reasoning != "" || len(message.ReasoningDetails) != 0 || len(message.Blocks) != 1 {
				t.Fatalf("message=%+v err=%v attempts=%d resets=%d", message, err, attempts, resets)
			}
		})
	}
}

func TestTransportPolicyEmptyAndDeadlineShareRetryBudget(t *testing.T) {
	client := New()
	attempts, resets := 0, 0
	client.HTTP.Transport = policyRoundTripper(func(r *http.Request) (*http.Response, error) {
		attempts++
		switch attempts {
		case 2:
			if _, ok := r.Context().Deadline(); !ok {
				return nil, errors.New("attempt has no request deadline")
			}
			<-r.Context().Done()
			return nil, r.Context().Err()
		case 3:
			response := policyResponse("temporarily unavailable")
			response.StatusCode = http.StatusServiceUnavailable
			return response, nil
		default:
			return policyResponse("data: [DONE]\n\n"), nil
		}
	})
	_, err := client.Complete(context.Background(), Request{URL: "http://provider.invalid", Model: "m", RequestTimeout: 20 * time.Millisecond}, func(delta DeltaEvent) {
		if delta.Reset {
			resets++
		}
	})
	if err == nil || !strings.Contains(err.Error(), "empty response") || attempts != 4 || resets != 3 {
		t.Fatalf("err=%v attempts=%d resets=%d", err, attempts, resets)
	}
}

func TestTransportPolicyMalformedCompletedToolsAreNotEmpty(t *testing.T) {
	client := New()
	attempts := 0
	client.HTTP.Transport = policyRoundTripper(func(r *http.Request) (*http.Response, error) {
		attempts++
		return policyResponse("data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"{}\"}}]}}]}\n\ndata: [DONE]\n\n"), nil
	})
	_, err := client.Complete(context.Background(), Request{URL: "http://provider.invalid", Model: "m"}, nil)
	if err == nil || !strings.Contains(err.Error(), "tool call has no valid") || attempts != 1 {
		t.Fatalf("err=%v attempts=%d", err, attempts)
	}
}
