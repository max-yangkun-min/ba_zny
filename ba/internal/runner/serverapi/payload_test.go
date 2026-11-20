package serverapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
)

func TestPayloadDeliveryHasBoundedFailureCost(t *testing.T) {
	for _, test := range []struct {
		name                                                          string
		timeout, cancel, cancelOnReport, retry, unavailable, rejected bool
	}{
		{name: "report_timeout", timeout: true}, {name: "cancelled_provider", timeout: true, cancel: true},
		{name: "retry_then_success", timeout: true, retry: true}, {name: "report_unavailable", unavailable: true},
		{name: "cancel_during_report", timeout: true, cancelOnReport: true}, {name: "service_upgrading", rejected: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			var reports, calls atomic.Int32
			release := make(chan struct{})
			reportStarted := make(chan struct{})
			reporting := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				reports.Add(1)
				_, _ = io.Copy(io.Discard, r.Body)
				if test.cancelOnReport {
					close(reportStarted)
				}
				if test.rejected {
					http.Error(w, "service upgrading", 503)
					return
				}
				if test.timeout {
					select {
					case <-r.Context().Done():
					case <-release:
					}
					return
				}
				fmt.Fprint(w, `{"accepted":true}`)
			}))
			defer reporting.Close()
			defer close(release)
			if test.unavailable {
				reporting.Close()
			}
			api, err := New(reporting.URL, make([]byte, 32))
			if err != nil {
				t.Fatal(err)
			}
			api.EnablePluginGateway(reporting.URL)
			ctx, cancel := context.WithCancel(llm.WithCallIdentity(context.Background(), llm.CallIdentity{SessionID: "s1", UserID: "u", RunID: "run", LoopName: "root"}))
			defer cancel()
			if test.cancelOnReport {
				go func() { <-reportStarted; cancel() }()
			}
			provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				count := calls.Add(1)
				if test.retry && count == 1 {
					http.Error(w, "temporary", 503)
					return
				}
				fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\n")
				w.(http.Flusher).Flush()
				if test.cancel {
					<-r.Context().Done()
					return
				}
				fmt.Fprint(w, "data: [DONE]\n\n")
			}))
			defer provider.Close()
			model := llm.New()
			model.Observe = api.RecordLLMAttempt
			started := time.Now()
			result, err := model.Complete(ctx, llm.Request{URL: provider.URL, Model: "m"}, func(event llm.DeltaEvent) {
				if test.cancel && event.Content != "" {
					cancel()
				}
			})
			elapsed := time.Since(started)
			wantCalls := int32(1)
			upper := 1500 * time.Millisecond
			if test.retry {
				wantCalls = 2
				upper = 3500 * time.Millisecond
			}
			if elapsed > upper {
				t.Fatalf("report delayed business for %v", elapsed)
			}
			if test.timeout && elapsed < time.Duration(wantCalls)*450*time.Millisecond {
				t.Fatalf("timeout was not exercised: %v", elapsed)
			}
			if calls.Load() != wantCalls || (!test.unavailable && reports.Load() != wantCalls) {
				t.Fatalf("provider=%d reports=%d", calls.Load(), reports.Load())
			}
			if test.cancel || test.cancelOnReport {
				if !errors.Is(err, context.Canceled) {
					t.Fatalf("error=%v", err)
				}
			} else if err != nil || result.Content != "ok" {
				t.Fatalf("result=%+v error=%v", result, err)
			}
			t.Logf("attempts=%d elapsed=%v (500ms maximum added HTTP wait per attempt)", wantCalls, elapsed)
		})
	}
}

func TestPayloadObservationNeverSendsCredentialHeadersOrSecretURL(t *testing.T) {
	var mu sync.Mutex
	var received map[string]any
	reporting := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") == "" {
			t.Error("missing service authentication")
		}
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
		}
		mu.Lock()
		received = body
		mu.Unlock()
		fmt.Fprint(w, `{"accepted":true}`)
	}))
	defer reporting.Close()
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "provider-secret header-secret custom-token-marker prefixed-token-marker URL-user URL-password query-secret fragment-secret", 400)
	}))
	defer provider.Close()
	api, err := New(reporting.URL, make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	api.EnablePluginGateway(reporting.URL)
	model := llm.New()
	model.Observe = api.RecordLLMAttempt
	ctx := llm.WithCallIdentity(context.Background(), llm.CallIdentity{SessionID: "s1", UserID: "u", RunID: "run", LoopName: "root", Source: "sdk"})
	ctx = WithRegistryToken(ctx, "s1", "registry-secret")
	endpoint := strings.Replace(provider.URL, "http://", "http://URL-user:URL-password@", 1) + "?token=query-secret#fragment-secret"
	_, err = model.Complete(ctx, llm.Request{URL: endpoint, Model: "m", APIKey: "provider-secret", Headers: map[string]string{"Authorization": "Bearer header-secret", "api-key": "custom-token-marker", "X-Custom-Auth": "Token prefixed-token-marker"}}, nil)
	if err == nil {
		t.Fatal("expected provider failure")
	}
	mu.Lock()
	defer mu.Unlock()
	raw, _ := json.Marshal(received)
	for _, secret := range []string{"provider-secret", "header-secret", "custom-token-marker", "prefixed-token-marker", "URL-user", "URL-password", "query-secret", "fragment-secret", "registry-secret", "Authorization", "registry_token"} {
		if strings.Contains(string(raw), secret) {
			t.Fatalf("observation leaked %s", secret)
		}
	}
	if received["request_url"] != provider.URL+"/chat/completions" || received["error"] == nil || received["request_body"] == nil || received["source"] != "sdk" {
		t.Fatalf("observation=%v", received)
	}
}
