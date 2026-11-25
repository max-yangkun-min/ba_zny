package llm

import (
	"bufio"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"regexp"
	"strings"
	"unicode"
)

func providerResponseError(req Request, status int, body string) error {
	switch providerErrorCategory(status, body) {
	case "blade_agent_required", "billing", "content_filter":
		// Explicit rejection codes take precedence over wording-based recovery.
	default:
		if imageInputUnsupportedResponse(status, body) {
			markModelTextOnly(req.URL, req.Model, req.VisionOverrideEpoch)
			return ErrImageInputUnsupported
		}
		if contextOverflowResponse(status, body) {
			return fmt.Errorf("%w: %s", ErrContextLengthExceeded, body)
		}
	}
	return &providerHTTPError{status: status, message: body, authMode: req.ModelAuthMode}
}

type providerErrorDetails struct {
	Code       string `json:"code"`
	Type       string `json:"type"`
	Message    string `json:"message"`
	Detail     string `json:"detail"`
	structured bool
}

func errorDetails(body string) providerErrorDetails {
	body = strings.TrimSpace(body)
	if body == "" || strings.HasPrefix(body, "<") {
		return providerErrorDetails{}
	}
	var envelope struct {
		providerErrorDetails
		Error json.RawMessage `json:"error"`
	}
	if body[0] != '{' {
		if json.Valid([]byte(body)) {
			return providerErrorDetails{}
		}
		return providerErrorDetails{Message: body}
	}
	// Keep parsable fields even if a provider uses a numeric code or object detail.
	_ = json.Unmarshal([]byte(body), &envelope)
	var details providerErrorDetails
	if json.Unmarshal(envelope.Error, &details) != nil {
		_ = json.Unmarshal(envelope.Error, &details.Message)
	}
	if details.Code == "" {
		details.Code = envelope.Code
	}
	if details.Type == "" {
		details.Type = envelope.Type
	}
	if strings.TrimSpace(details.Message) == "" {
		details.Message = envelope.Message
	}
	if strings.TrimSpace(details.Message) == "" {
		details.Message = details.Detail
	}
	if strings.TrimSpace(details.Message) == "" {
		details.Message = envelope.Detail
	}
	details.structured = true
	return details
}

func providerErrorCategory(status int, body string) string {
	details := errorDetails(body)
	code, kind, message := strings.ToLower(details.Code), strings.ToLower(details.Type), strings.ToLower(details.Message)
	hasCode := func(value string) bool { return code == value || kind == value }
	contains := func(markers ...string) bool {
		for _, marker := range markers {
			if strings.Contains(code, marker) || strings.Contains(kind, marker) || strings.Contains(message, marker) {
				return true
			}
		}
		return false
	}
	switch {
	case (status == http.StatusForbidden || status == http.StatusOK) &&
		(hasCode("blade_agent_required") || strings.Contains(message, "blade agent x-title")):
		return "blade_agent_required"
	case status == http.StatusPaymentRequired ||
		(status == http.StatusBadRequest || status == http.StatusForbidden || status == http.StatusTooManyRequests || status == http.StatusOK) &&
			(contains("insufficient_quota", "insufficient_balance", "billing_hard_limit_reached", "accountoverdueerror", "arrearage", "credit balance is too low",
				"insufficient balance", "insufficient user balance", "not enough balance", "余额不足", "欠费", "额度不足") ||
				contains("quota") && contains("exceed")):
		return "billing"
	case contains("content_filter", "data_inspection_failed"):
		return "content_filter"
	case status == http.StatusServiceUnavailable && hasCode("model_transitioning"):
		return "model_transitioning"
	case status == http.StatusServiceUnavailable && hasCode("capability_unavailable"):
		return "capability_unavailable"
	case status == http.StatusServiceUnavailable && hasCode("billing_unavailable"):
		return "billing_unavailable"
	case status == http.StatusRequestTimeout:
		return "timeout"
	case status == http.StatusRequestEntityTooLarge:
		return "payload_too_large"
	case status >= http.StatusInternalServerError:
		if contains("overloaded", "service_unavailable") ||
			(!details.structured && (status == http.StatusBadGateway || status == http.StatusServiceUnavailable || status == http.StatusGatewayTimeout)) {
			return "upstream_unavailable"
		}
		return ""
	case status != http.StatusBadRequest && hasCode("context_length_exceeded"):
		return ""
	case status == http.StatusUnauthorized || contains("authentication", "unauthorized") || hasCode("invalid_api_key"):
		return "authentication"
	case (status == http.StatusForbidden || status == http.StatusOK) && (hasCode("capability_required") || hasCode("permission_denied")):
		return "capability_required"
	case contains("model_not_found", "model not found"):
		return "model_not_found"
	case status == http.StatusNotFound:
		return "resource_not_found"
	case status == http.StatusTooManyRequests || contains("rate_limit", "rate limit", "cooldown"):
		return "rate_limit"
	default:
		return ""
	}
}

var providerSecret = regexp.MustCompile(`(?i)` +
	`\b(?:set-cookie|cookie)\s*[:=].*|` +
	`\b(?:bearer|basic|token)\s+[^\s,;]+|\bsk-[\w-]+|` +
	`\b(?:[\w-]*(?:token|api[_-]?key|[_-]key|password|secret)|key|authorization)["']?\s*[:=]\s*` +
	`(?:(?:bearer|basic|token)\s+)?(?:"[^"]*"|'[^']*'|[^\s,;]+)`)

const providerPathPrefix = `(?:\b[a-z]:[\\/]|\\\\|/)`

var providerLocation = regexp.MustCompile(`(?i)` +
	`\b[a-z][a-z0-9+.-]*://[^\s<>"']+|` +
	`"` + providerPathPrefix + `[^"]*"|'` + providerPathPrefix + `[^']*'|` +
	providerPathPrefix + `[^\s<>"',;]+|` +
	`(?:[\w.+-]+(?::[^\s@]+)?@)?\b(?:[a-z0-9_-]+\.)+(?:[a-z]{2,}|[0-9]+)(?::[0-9]+)?\b|` +
	`\b(?:host|hostname|endpoint|address|addr)\s*[:=]\s*[^\s,;]+|\blocalhost(?::[0-9]+)?\b|\b[a-z0-9_-]+:[0-9]{2,5}\b|` +
	`\[[0-9a-f:]+\](?::[0-9]+)?|(?:[a-f0-9]{1,4}:){2,}[a-f0-9:]*|::[a-f0-9:]+`)

var providerStack = regexp.MustCompile(`(?i)traceback|stack[ _-]?trace|goroutine [0-9]+|(?:^|\s)at\s+[\w.$]+\(|\bfile\s+["'][^"']+["'],\s*line\s+\d+|panic:`)

func sanitizeProviderSummary(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" || strings.ContainsAny(raw, "<>") || providerStack.MatchString(raw) {
		return ""
	}
	// Embedded control characters could split credentials or connect log lines.
	for _, r := range raw {
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
			return ""
		}
	}
	raw = providerSecret.ReplaceAllString(raw, "[已隐藏]")
	raw = providerLocation.ReplaceAllString(raw, "[已隐藏]")
	raw = strings.Join(strings.Fields(raw), " ")
	if strings.Trim(strings.ReplaceAll(raw, "[已隐藏]", ""), " :;,.-") == "" {
		return ""
	}
	runes := []rune(raw)
	if len(runes) > 160 {
		raw = string(runes[:159]) + "…"
	}
	return raw
}

func providerSummary(body string) string {
	details := errorDetails(body)
	if !details.structured {
		return ""
	}
	return details.Message
}

// IsNonRetryableProviderError identifies model rejections that will not improve
// if a caller repeats the same request.
func IsNonRetryableProviderError(err error) bool {
	var window RequestWindowTooSmall
	var response *providerHTTPError
	return errors.As(err, &window) || errors.Is(err, errContentFilter) || errors.Is(err, errInvalidURL) ||
		isCertificateError(err) || (errors.As(err, &response) && !retryableProviderError(response))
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

// SafeProviderErrorMessage returns guidance from recognized errors and sanitized
// structured provider messages.
func SafeProviderErrorMessage(err error) string {
	var window RequestWindowTooSmall
	if errors.As(err, &window) {
		return window.Error()
	}
	if errors.Is(err, ErrImageInputUnsupported) {
		return ErrImageInputUnsupported.Error()
	}
	switch {
	case errors.Is(err, context.Canceled):
		return ""
	case errors.Is(err, ErrIdle):
		return "模型长时间未返回响应，请稍后重试。"
	case errors.Is(err, context.DeadlineExceeded):
		return "模型请求超时，请稍后重试。"
	case errors.Is(err, ErrContextLengthExceeded):
		return "对话超出当前模型上下文上限，请精简内容或切换其他模型。"
	case errors.Is(err, errContentFilter):
		return "输入或输出内容未通过模型安全审核，请调整内容后重试。"
	case errors.Is(err, ErrEmptyResponse), errors.Is(err, io.EOF):
		return "模型未返回有效内容，请重试。"
	case errors.Is(err, errIncompleteStream), errors.Is(err, errTruncatedStreamFrame), errors.Is(err, errInvalidResponse),
		errors.Is(err, io.ErrUnexpectedEOF), errors.Is(err, bufio.ErrTooLong):
		return "模型响应中断或格式无效，请稍后重试。"
	case errors.Is(err, errInvalidURL):
		return "模型服务地址无效，请检查模型服务配置。"
	case isCertificateError(err):
		return "模型服务安全证书校验失败，请检查服务配置。"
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
	case "blade_agent_required":
		return "模型网关未识别当前 Blade Agent 版本，请联系管理员检查部署版本或网关配置。"
	case "model_transitioning":
		return "模型服务正在切换，请稍后重试。"
	case "capability_unavailable":
		return "模型权限校验服务暂时不可用，请稍后重试。"
	case "billing_unavailable":
		return "模型计费服务暂时不可用，请稍后重试。"
	case "timeout":
		return SafeProviderErrorMessage(context.DeadlineExceeded)
	case "payload_too_large":
		return "请求内容或附件过大，超出模型服务限制，请精简后重试。"
	case "content_filter":
		return SafeProviderErrorMessage(errContentFilter)
	case "billing":
		if authMode == PersonalModelAuthMode {
			return "当前个人模型账户余额不足，请检查服务商账户或切换其他模型。"
		}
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
		if failure == nil {
			return ""
		}
		summary := failure.safeSummary
		if summary == nil {
			value := sanitizeProviderSummary(providerSummary(failure.message))
			summary = &value
		}
		prefix := fmt.Sprintf("模型服务返回错误（HTTP %d）", failure.status)
		if failure.status == http.StatusForbidden {
			prefix = "模型服务拒绝了当前请求（HTTP 403）"
		} else if failure.status == http.StatusOK {
			prefix = "模型服务返回错误"
		}
		if *summary != "" {
			return prefix + "：" + *summary
		}
		return prefix + "，请稍后重试。"
	}
}

func isCertificateError(err error) bool {
	var tlsError *tls.CertificateVerificationError
	var unknownAuthority x509.UnknownAuthorityError
	var invalidCert x509.CertificateInvalidError
	var hostname x509.HostnameError
	return errors.As(err, &tlsError) || errors.As(err, &unknownAuthority) ||
		errors.As(err, &invalidCert) || errors.As(err, &hostname)
}
