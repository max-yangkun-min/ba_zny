package llm

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestProviderErrorCategoryPrioritizesServiceFailures(t *testing.T) {
	for _, tc := range []struct {
		status         int
		body, category string
	}{
		{400, `{"error":{"type":"authentication_error","message":"rate limit"}}`, "authentication"},
		{500, `{"error":{"code":"authentication_error","message":"rate limit"}}`, "upstream_unavailable"},
		{429, `{"error":{"message":"insufficient balance; rate limit"}}`, "billing"},
		{404, `{"error":{"message":"unknown API endpoint"}}`, "resource_not_found"},
		{403, `{"error":{"code":"model_not_found","message":"cooldown"}}`, "model_not_found"},
		{413, `{"error":{"code":"context_length_exceeded","message":"rate limit"}}`, ""},
		{401, `{"error":{"code":"context_length_exceeded","message":"unauthorized"}}`, ""},
		{413, `{"error":{"message":"cooldown"}}`, "rate_limit"},
		{400, `{"error":{"message":"","detail":"cooldown"}}`, "rate_limit"},
		{422, `{"error":{"message":"invalid schema","detail":"cooldown"}}`, ""},
		{503, `{"error":{"message":"overloaded"}}`, "upstream_unavailable"},
	} {
		if got := providerErrorCategory(tc.status, tc.body); got != tc.category {
			t.Errorf("status=%d body=%s category=%q want=%q", tc.status, tc.body, got, tc.category)
		}
	}
}

func TestSafeProviderGuidanceNeverCopiesErrorText(t *testing.T) {
	for _, tc := range []struct {
		err      error
		guidance string
	}{
		{&providerHTTPError{status: 403, message: `{"error":{"code":"capability_required","message":"private-marker"}}`}, "未开通此模型"},
		{&providerHTTPError{status: 401, message: "private-marker"}, "模型服务身份验证失败"},
		{&providerHTTPError{status: 429, message: "private-marker"}, "请求过于频繁"},
		{&providerHTTPError{status: 503, message: "private-marker"}, "模型服务暂时不可用"},
		{&net.OpError{Op: "dial", Net: "tcp", Err: errors.New("private-marker")}, "无法连接模型服务"},
		{errors.New("private-marker"), ""},
	} {
		got := SafeProviderErrorMessage(fmt.Errorf("private-marker: %w", tc.err))
		if !strings.Contains(got, tc.guidance) || tc.guidance == "" && got != "" || strings.Contains(got, "private-marker") {
			t.Fatalf("unsafe guidance=%q", got)
		}
	}
}

// All successful-HTTP error envelopes retain the same strict classifiers as
// failed HTTP responses, without inventing a 400/429 status from arbitrary JSON.
func TestInBandProviderErrorsUseSharedClassification(t *testing.T) {
	for _, wire := range []string{"sse", "json", "nonstream"} {
		for _, tc := range []struct {
			name, body, guidance string
			overflow, retry      bool
		}{
			{"overflow", `{"type":"invalid_request_error","code":"context_length_exceeded","message":"too many tokens"}`, "", true, false},
			{"code-only", `{"code":"context_length_exceeded","message":"rate limit"}`, "", false, false},
			{"wording-only", `{"message":"Maximum context length exceeded"}`, "", false, false},
			{"rate-limit", `{"message":"rate limit reached"}`, "", false, true},
			{"cooldown", `{"message":"model cooldown"}`, "", false, true},
			{"authentication", `{"type":"authentication_error","message":"rate limit; raw-private-diagnostic; api-secret; Bearer header-secret; custom-secret; prefixed-secret; 1"}`, "模型密钥", false, false},
			{"billing", `{"message":"quota exceeded; rate limit; raw-private-diagnostic"}`, "余额不足", false, false},
			{"model", `{"code":"model_not_found","message":"cooldown; raw-private-diagnostic"}`, "模型未开放或不存在", false, false},
			{"unknown", `{"message":"invalid schema; raw-private-diagnostic"}`, "", false, false},
			{"malformed-error", `[]`, "", false, false},
			{"image-wording", `{"message":"does not support image input"}`, "", false, false},
		} {
			t.Run(wire+"/"+tc.name, func(t *testing.T) {
				t.Parallel()
				var calls atomic.Int32
				endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if calls.Add(1) == 1 {
						if wire == "sse" {
							fmt.Fprintf(w, "data: {\"error\":%s}\n\n", tc.body)
						} else {
							fmt.Fprintf(w, `{"error":%s}`, tc.body)
						}
						return
					}
					if wire == "nonstream" {
						fmt.Fprint(w, `{"choices":[{"message":{"content":"recovered"}}]}`)
					} else {
						fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"recovered\"}}]}\n\ndata: [DONE]\n\n")
					}
				}))
				defer endpoint.Close()
				request := Request{URL: endpoint.URL, Model: "m", ModelAuthMode: "fixed_key", APIKey: "api-secret", Headers: map[string]string{
					"Authorization": "Bearer header-secret", "api-key": "custom-secret",
					"X-Custom-Auth": "Token prefixed-secret",
					"X-Short":       "1", "X-Common": "authentication_error", "X-Retry": "rate limit",
				}}
				if wire == "nonstream" {
					request.ExtraBody = map[string]any{"stream": false}
				}
				resets := 0
				message, err := New().Complete(context.Background(), request, func(delta DeltaEvent) {
					if delta.Reset {
						resets++
					}
				})
				if tc.retry {
					if err != nil || calls.Load() != 2 || resets != 1 || message.Content != "recovered" {
						t.Fatalf("retry: calls=%d resets=%d message=%+v err=%v", calls.Load(), resets, message, err)
					}
					return
				}
				if err == nil || calls.Load() != 1 || resets != 0 || errors.Is(err, ErrContextLengthExceeded) != tc.overflow || errors.Is(err, ErrImageInputUnsupported) {
					t.Fatalf("classification: calls=%d resets=%d err=%v", calls.Load(), resets, err)
				}
				for _, secret := range []string{"api-secret", "header-secret", "custom-secret", "prefixed-secret", "1", "authentication_error", "rate limit"} {
					if strings.Contains(err.Error(), secret) {
						t.Fatalf("credentials reached provider error: %v", err)
					}
				}
				guidance := SafeProviderErrorMessage(err)
				if !strings.Contains(guidance, tc.guidance) || tc.guidance == "" && guidance != "" || strings.Contains(guidance, "raw-private-diagnostic") {
					t.Fatalf("guidance=%q want=%q", guidance, tc.guidance)
				}
			})
		}
	}
}
