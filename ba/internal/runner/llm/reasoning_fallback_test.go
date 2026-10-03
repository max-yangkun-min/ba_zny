package llm

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestReasoningFallbackOnlyUsesAdvertisedLevels(t *testing.T) {
	options := []ReasoningFallback{
		{Value: "advanced", Preference: 2, ThinkingParams: map[string]any{"reasoning_effort": "advanced"}},
		{Value: "high", Preference: 2, ThinkingParams: map[string]any{"reasoning": map[string]any{"effort": "high"}}},
		{Value: "low", Preference: 4, ThinkingParams: map[string]any{"reasoning_effort": "low"}},
	}
	for _, test := range []struct{ message, want string }{
		{`Valid levels: ["low", "high"]; received max`, "high"},
		{`Valid levels: low, medium, or advanced. Received: maximum`, "advanced"},
		{`valid level: HIGH`, "HIGH"},
		{`{"error":"Valid levels: high"}`, "high"},
		{`Valid levels: advanced and high`, "advanced"},
		{`Valid levels: high and advanced`, "high"},
		{`Valid levels: disabled; received high`, ""},
		{`invalid request, high is unsupported`, ""},
	} {
		t.Run(test.message, func(t *testing.T) {
			params, ok := reasoningFallback(options, &providerHTTPError{status: 400, message: test.message})
			if ok != (test.want != "") {
				t.Fatalf("params=%v accepted=%v", params, ok)
			}
			if !ok {
				return
			}
			value := params["reasoning_effort"]
			if nested, ok := params["reasoning"].(map[string]any); ok {
				value = nested["effort"]
			}
			if value != test.want {
				t.Fatalf("value=%v want=%s", value, test.want)
			}
		})
	}
	if options[1].ThinkingParams["reasoning"].(map[string]any)["effort"] != "high" {
		t.Fatal("frozen options mutated")
	}
	for _, status := range []int{401, 403, 429, 500} {
		if _, ok := reasoningFallback(options, &providerHTTPError{status: status, message: "Valid levels: high"}); ok {
			t.Fatalf("fallback on HTTP %d", status)
		}
	}
	if _, ok := reasoningFallback(nil, &providerHTTPError{status: 400, message: "Valid levels: high"}); ok {
		t.Fatal("fallback with thinking disabled")
	}
}

func TestReasoningFallbackSharesRetryBudgetAndCancellation(t *testing.T) {
	for _, test := range []struct {
		name      string
		failures  int
		cancel    bool
		wantCalls int
	}{
		{name: "budget_exhausted", failures: 3, wantCalls: 4},
		{name: "cancel_before_fallback_send", cancel: true, wantCalls: 1},
	} {
		t.Run(test.name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			calls := 0
			endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls++
				if calls <= test.failures {
					http.Error(w, "temporary failure", 503)
					return
				}
				w.WriteHeader(400)
				fmt.Fprint(w, `{"error":{"message":"Valid levels: high"}}`)
			}))
			defer endpoint.Close()
			_, err := New().Complete(ctx, Request{URL: endpoint.URL, Model: "m", ThinkingParams: map[string]any{"reasoning_effort": "max"},
				ReasoningFallbacks: []ReasoningFallback{{Value: "high", ThinkingParams: map[string]any{"reasoning_effort": "high"}}}}, func(event DeltaEvent) {
				if test.cancel && event.Reset {
					cancel()
				}
			})
			if err == nil || calls != test.wantCalls {
				t.Fatalf("calls=%d error=%v", calls, err)
			}
			if test.cancel && !errors.Is(err, context.Canceled) {
				t.Fatalf("error=%v", err)
			}
		})
	}
}
