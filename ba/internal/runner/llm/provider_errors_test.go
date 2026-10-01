package llm

import (
	"errors"
	"fmt"
	"net"
	"strings"
	"testing"
)

func TestProviderErrorCategoryPreservesLegacyPrecedence(t *testing.T) {
	for _, tc := range []struct {
		status         int
		body, category string
	}{
		{400, `{"error":{"type":"authentication_error","message":"rate limit"}}`, "authentication"},
		{500, `{"error":{"code":"authentication_error","message":"rate limit"}}`, "authentication"},
		{429, `{"error":{"message":"insufficient balance; rate limit"}}`, "billing"},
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
