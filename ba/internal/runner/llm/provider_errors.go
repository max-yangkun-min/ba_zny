package llm

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"strings"
)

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

func providerErrorCategory(status int, body string) string {
	details := errorDetails(body)
	code := strings.ToLower(details.Code)
	if code == "" {
		code = strings.ToLower(details.Type)
	}
	message := strings.ToLower(details.Message)
	switch {
	case status >= http.StatusInternalServerError:
		return "upstream_unavailable"
	case status != http.StatusBadRequest && code == "context_length_exceeded":
		return ""
	case status == http.StatusUnauthorized || strings.Contains(code, "authentication") || strings.Contains(message, "unauthorized"):
		return "authentication"
	case status == http.StatusForbidden && (code == "capability_required" || code == "permission_denied"):
		return "capability_required"
	case status == http.StatusPaymentRequired || strings.Contains(message, "insufficient balance") || strings.Contains(message, "quota") && strings.Contains(message, "exceed"):
		return "billing"
	case strings.Contains(code, "model_not_found") || strings.Contains(message, "model not found"):
		return "model_not_found"
	case status == http.StatusNotFound:
		return "resource_not_found"
	case status == http.StatusTooManyRequests || strings.Contains(message, "rate limit") || strings.Contains(message, "cooldown"):
		return "rate_limit"
	default:
		return ""
	}
}

// RequestWindowTooSmall means the request could not fit even after local preparation.
type RequestWindowTooSmall struct {
	Window   int
	Personal bool
}

func (e RequestWindowTooSmall) Error() string {
	if e.Personal {
		return fmt.Sprintf("当前个人模型的上下文上限（%d tokens）不足。请在「设置 → 我的模型」按服务商公布的上限调整，或选择其他模型。", e.Window)
	}
	return "当前模型的上下文上限不足，请选择上下文上限更大的模型。"
}

// SafeProviderErrorMessage exposes only established user guidance. Raw provider
// bodies, endpoints and credentials remain outside durable/live user errors.
func SafeProviderErrorMessage(err error) string {
	var window RequestWindowTooSmall
	if errors.As(err, &window) {
		return window.Error()
	}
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
		if authMode == PersonalModelAuthMode {
			return "个人模型身份验证失败，请在设置中检查 API 密钥。"
		}
		if authMode == "fixed_key" || authMode == "none" {
			return "模型服务身份验证失败，请联系管理员检查模型密钥和服务状态。"
		}
		return "模型服务身份验证失败，请稍后重试；若持续失败，请联系管理员检查服务。"
	case "capability_required":
		return "当前账号未开通此模型，请重新选择可用模型或联系管理员开通。"
	case "billing":
		return "当前模型服务余额不足，请联系管理员补充余额或切换其他模型。"
	case "model_not_found":
		return "当前模型未开放或不存在，请重新选择可用模型。"
	case "resource_not_found":
		return "模型服务找不到请求的资源，请检查模型服务地址或模型名称。"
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
