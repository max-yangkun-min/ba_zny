package llm

import (
	"context"
	"crypto/x509"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"unicode/utf8"
)

func TestProviderErrorCategoryPrioritizesServiceFailures(t *testing.T) {
	for _, tc := range []struct {
		status         int
		body, category string
	}{
		{400, `{"error":{"type":"authentication_error","message":"rate limit"}}`, "authentication"},
		{500, `{"error":{"code":"authentication_error","message":"rate limit"}}`, ""},
		{429, `{"error":{"message":"insufficient balance; rate limit"}}`, "billing"},
		{404, `{"error":{"message":"unknown API endpoint"}}`, "resource_not_found"},
		{403, `{"error":{"code":"model_not_found","message":"cooldown"}}`, "model_not_found"},
		{413, `{"error":{"code":"context_length_exceeded","message":"rate limit"}}`, "payload_too_large"},
		{401, `{"error":{"code":"context_length_exceeded","message":"unauthorized"}}`, ""},
		{413, `{"error":{"message":"cooldown"}}`, "payload_too_large"},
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
	for _, wire := range []string{"sse", "sse-event", "json", "nonstream"} {
		for _, tc := range []struct {
			name, body, guidance string
			overflow, retry      bool
		}{
			{"overflow", `{"type":"invalid_request_error","code":"context_length_exceeded","message":"too many tokens"}`, "", true, false},
			{"code-only", `{"code":"context_length_exceeded","message":"rate limit"}`, "模型服务返回错误", false, false},
			{"wording-only", `{"message":"Maximum context length exceeded"}`, "Maximum context length exceeded", false, false},
			{"rate-limit", `{"message":"rate limit reached"}`, "", false, true},
			{"cooldown", `{"message":"model cooldown"}`, "", false, true},
			{"authentication", `{"type":"authentication_error","message":"rate limit; raw-private-diagnostic; api-secret; Bearer header-secret; custom-secret; prefixed-secret; 1"}`, "模型密钥", false, false},
			{"billing", `{"message":"quota exceeded; rate limit; raw-private-diagnostic"}`, "余额不足", false, false},
			{"gateway-header", `{"type":"blade_agent_required","message":"raw-private-diagnostic"}`, "模型网关未识别", false, false},
			{"content-filter", `{"code":"data_inspection_failed","message":"rate limit; raw-private-diagnostic"}`, "安全审核", false, false},
			{"model", `{"code":"model_not_found","message":"cooldown; raw-private-diagnostic"}`, "模型未开放或不存在", false, false},
			{"unknown", `{"message":"invalid schema; Bearer raw-private-diagnostic; api-secret"}`, "invalid schema", false, false},
			{"malformed-error", `[]`, "模型服务返回错误，请稍后重试", false, false},
			{"image-wording", `{"message":"does not support image input"}`, "模型服务返回错误", false, false},
		} {
			t.Run(wire+"/"+tc.name, func(t *testing.T) {
				t.Parallel()
				var calls atomic.Int32
				endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if calls.Add(1) == 1 {
						if wire == "sse-event" {
							if tc.body == `[]` {
								fmt.Fprint(w, "event: error\ndata: {}\n\n")
							} else {
								fmt.Fprintf(w, "event: error\ndata: %s\n\n", tc.body)
							}
						} else if wire == "sse" {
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
				if (tc.guidance != "" && !strings.Contains(guidance, tc.guidance)) || strings.Contains(guidance, "raw-private-diagnostic") || strings.Contains(guidance, "api-secret") {
					t.Fatalf("guidance=%q want=%q", guidance, tc.guidance)
				}
			})
		}
	}
}

func TestProviderStatusGuidanceAndRetry(t *testing.T) {
	for _, tc := range []struct {
		status               int
		body, auth, guidance string
		retry                bool
	}{
		{403, `{"error":"Use Blade Agent X-Title"}`, "", "模型网关未识别", false},
		{402, `{}`, "", "当前模型服务余额不足", false},
		{429, `{"error":{"code":"rate_limit","type":"insufficient_quota"}}`, PersonalModelAuthMode, "个人模型账户余额不足", false},
		{403, `{"code":"permission_denied","type":"AccountOverdueError"}`, "", "当前模型服务余额不足", false},
		{400, `{"detail":"Credit balance is too low"}`, "", "当前模型服务余额不足", false},
		{429, "余额不足", "", "当前模型服务余额不足", false},
		{429, `{"code":"rate_limit"}`, "", "请求过于频繁", true},
		{503, `{"code":"model_transitioning"}`, "", "服务正在切换", true},
		{503, `{"code":"capability_unavailable"}`, "", "权限校验服务暂时不可用", true},
		{503, `{"code":"billing_unavailable"}`, "", "计费服务暂时不可用", true},
		{408, `{"detail":"private"}`, "", "模型请求超时", true},
		{413, `{"detail":"cooldown"}`, "", "请求内容或附件过大", false},
		{400, `{"error":{"code":"data_inspection_failed","message":"context length"}}`, "", "安全审核", false},
		{422, `{"detail":"Invalid schema"}`, "", "HTTP 422）：Invalid schema", false},
		{403, `{"error":"Use a different organization"}`, "", "HTTP 403）：Use a different organization", false},
		{500, `{"message":"Unexpected upstream state"}`, "", "HTTP 500）：Unexpected upstream state", true},
		{400, "<!DOCTYPE html><body>private</body>", "", "HTTP 400），请稍后重试", false},
	} {
		err := providerResponseError(Request{ModelAuthMode: tc.auth}, tc.status, tc.body)
		if guidance := SafeProviderErrorMessage(err); !strings.Contains(guidance, tc.guidance) || retryableProviderError(err) != tc.retry {
			t.Errorf("status=%d body=%s: guidance=%q retry=%t", tc.status, tc.body, guidance, retryableProviderError(err))
		}
	}
}

func TestProviderSummaryRedactsBeforeTruncation(t *testing.T) {
	raw := `Invalid schema; Bearer marker-bearer; apiKey=marker-key; password="marker password"; sk-marker; https://user:marker@10.4.5.6/private; 127.0.0.1:8080; service.lan; /home/marker/token; C:\private\marker; \\host\private\marker; actual-secret; Cookie: marker-cookie`
	body := fmt.Sprintf(`{"error":{"message":%q}}`, raw)
	err := redactProviderError(Request{APIKey: "actual-secret"}, &providerHTTPError{status: 422, message: body})
	guidance := SafeProviderErrorMessage(fmt.Errorf("outer-private: %w", err))
	if !strings.Contains(guidance, "Invalid schema") || !strings.Contains(guidance, "[已隐藏]") {
		t.Fatalf("unexpected guidance %q", guidance)
	}
	for _, secret := range []string{"marker", "actual-secret", "outer-private", "127.0.0.1", "service.lan", "private"} {
		if strings.Contains(guidance, secret) {
			t.Errorf("leaked %q in %q", secret, guidance)
		}
	}
	if summary := sanitizeProviderSummary(strings.Repeat("中文字", 100)); utf8.RuneCountInString(summary) != 160 || !strings.HasSuffix(summary, "…") {
		t.Fatalf("invalid truncation: %q", summary)
	}
	for _, raw := range []string{"<html>private</html>", "visible\nAuthorization: private", "traceback (most recent call last)", "bad\u202Etext"} {
		if summary := sanitizeProviderSummary(raw); summary != "" {
			t.Errorf("unsafe summary: %q", summary)
		}
	}
}

func TestProviderTransportGuidance(t *testing.T) {
	for _, tc := range []struct {
		err     error
		message string
	}{
		{ErrIdle, "长时间未返回"},
		{context.DeadlineExceeded, "请求超时"},
		{&url.Error{Err: x509.UnknownAuthorityError{}}, "证书校验失败"},
		{errInvalidURL, "服务地址无效"},
		{errTruncatedStreamFrame, "响应中断或格式无效"},
		{ErrEmptyResponse, "未返回有效内容"},
	} {
		if message := SafeProviderErrorMessage(tc.err); !strings.Contains(message, tc.message) {
			t.Errorf("guidance %q, want %q", message, tc.message)
		}
	}
}

func TestProviderContentFilterFinishWithoutContentDoesNotRetry(t *testing.T) {
	for _, body := range []string{
		"{\"choices\":[{\"finish_reason\":\"content_filter\",\"message\":{\"content\":\"\"}}]}",
		"data: {\"choices\":[{\"finish_reason\":\"content_filter\",\"delta\":{}}]}\n\ndata: [DONE]\n\n",
	} {
		var calls atomic.Int32
		endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			calls.Add(1)
			fmt.Fprint(w, body)
		}))
		_, err := New().Complete(context.Background(), Request{URL: endpoint.URL, Model: "m"}, nil)
		endpoint.Close()
		if calls.Load() != 1 || !errors.Is(err, errContentFilter) {
			t.Fatalf("calls=%d err=%v for %q", calls.Load(), err, body)
		}
	}
}
