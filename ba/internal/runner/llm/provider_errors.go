package llm

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"strings"
)

// HTTP failures, SSE error frames and JSON errors share the same envelope
// classifiers. Keep the actual HTTP status: a 200 error must not acquire the
// broader message-only context/image rejection rules reserved for 400/404.
func providerResponseError(req Request, status int, body string) error {
	if imageInputUnsupportedResponse(status, body) {
		markModelTextOnly(req.URL, req.Model, req.VisionOverrideEpoch)
		return ErrImageInputUnsupported
	}
	if contextOverflowResponse(status, body) {
		return fmt.Errorf("%w: %s", ErrContextLengthExceeded, body)
	}
	return &providerHTTPError{status: status, message: body, authMode: req.ModelAuthMode}
}

type providerErrorDetails struct {
	Code    string `json:"code"`
	Type    string `json:"type"`
	Message string `json:"message"`
}

func errorDetails(body string) providerErrorDetails {
	var envelope struct {
		Error providerErrorDetails `json:"error"`
	}
	_ = json.Unmarshal([]byte(body), &envelope)
	if strings.TrimSpace(envelope.Error.Message) == "" {
		envelope.Error.Message = body
	}
	return envelope.Error
}

// Keep the legacy permanent-error precedence before recognizing throttling by
// wording. Status alone is not sufficient for OpenAI-compatible gateways.
func providerErrorCategory(status int, body string) string {
	details := errorDetails(body)
	code := strings.ToLower(details.Code)
	if code == "" {
		code = strings.ToLower(details.Type)
	}
	message := strings.ToLower(details.Message)
	switch {
	case status != http.StatusBadRequest && code == "context_length_exceeded":
		return ""
	case status == http.StatusUnauthorized || strings.Contains(code, "authentication") || strings.Contains(message, "unauthorized"):
		return "authentication"
	case status == http.StatusPaymentRequired || strings.Contains(message, "insufficient balance") || strings.Contains(message, "quota") && strings.Contains(message, "exceed"):
		return "billing"
	case status == http.StatusNotFound || strings.Contains(code, "model_not_found") || strings.Contains(message, "model not found"):
		return "model_not_found"
	case status == http.StatusTooManyRequests || strings.Contains(message, "rate limit") || strings.Contains(message, "cooldown"):
		return "rate_limit"
	case status >= http.StatusInternalServerError:
		return "upstream_unavailable"
	default:
		return ""
	}
}

// SafeProviderErrorMessage exposes only established user guidance. Raw provider
// bodies, endpoints and credentials remain outside durable/live user errors.
func SafeProviderErrorMessage(err error) string {
	if errors.Is(err, ErrImageInputUnsupported) {
		return ErrImageInputUnsupported.Error()
	}
	var failure *providerHTTPError
	category, authMode := "", ""
	if errors.As(err, &failure) {
		category, authMode = providerErrorCategory(failure.status, failure.message), failure.authMode
	} else {
		var connection net.Error
		if errors.As(err, &connection) {
			category = "connection"
		}
	}
	switch category {
	case "authentication":
		if authMode == "fixed_key" || authMode == "none" {
			return "模型服务的管理员密钥无效或已过期，请联系管理员检查模型配置。"
		}
		return "当前账号的访问令牌无效或已过期，请在设置页面重新生成访问令牌。"
	case "billing":
		return "当前模型服务余额不足，请联系管理员补充余额或切换其他模型。"
	case "model_not_found":
		return "当前模型未开放或不存在，请重新选择可用模型。"
	case "rate_limit":
		return "当前模型请求过于频繁，请稍后重试。"
	case "upstream_unavailable":
		return "模型服务暂时不可用，请稍后重试或切换其他模型。"
	case "connection":
		return "无法连接模型服务，请检查网络或服务状态后重试。"
	default:
		return ""
	}
}
