package llm

import (
	"context"
	"encoding/json"
	"log"
	"net/url"
	"sort"
	"strings"
	"time"
	"unicode/utf8"
)

const payloadReportTimeout = 500 * time.Millisecond

type AttemptSummary struct {
	FinishReason string         `json:"finish_reason,omitempty"`
	Usage        map[string]any `json:"usage,omitempty"`
	ContentLen   int            `json:"content_len"`
}

// Attempt contains the existing payload-store contract, never HTTP headers.
// Body images refer to the existing model-v1 assets, outside the request wire.
type Attempt struct {
	CallIdentity
	ID               string          `json:"id"`
	Model            string          `json:"model"`
	RequestBody      json.RawMessage `json:"request_body"`
	RequestURL       string          `json:"request_url"`
	StartedAt        string          `json:"started_at"`
	FinishedAt       string          `json:"finished_at"`
	DurationMS       int64           `json:"duration_ms"`
	StreamDurationMS *int64          `json:"stream_duration_ms,omitempty"`
	Response         *AttemptSummary `json:"response,omitempty"`
	Error            string          `json:"error,omitempty"`
	DecisionTrace    map[string]any  `json:"decision_trace"`
}

type attemptRequest struct {
	body                         json.RawMessage
	url, model, id, finishReason string
}

func (c *Client) observeAttempt(ctx context.Context, req Request, captured attemptRequest, message Message, err error, started time.Time, index int, fallback bool) {
	identity := CallIdentityFromContext(ctx)
	if c.Observe == nil || identity.SessionID == "" || len(captured.body) == 0 {
		return
	}
	finished := time.Now()
	record := Attempt{CallIdentity: identity, ID: captured.id, Model: captured.model,
		RequestBody: captured.body, RequestURL: safeProviderURL(captured.url),
		StartedAt: started.UTC().Format(time.RFC3339Nano), FinishedAt: finished.UTC().Format(time.RFC3339Nano), DurationMS: finished.Sub(started).Milliseconds(),
		DecisionTrace: map[string]any{"provider_attempt": index + 1, "call_role": identity.CallRole, "parent_loop_name": identity.ParentLoopName, "reasoning_fallback_used": fallback},
	}
	if record.ID == "" {
		record.ID = randomRequestID()
	}
	if message.Role != "" || message.Content != "" || message.Usage != nil {
		record.Response = &AttemptSummary{FinishReason: captured.finishReason, Usage: message.Usage, ContentLen: utf8.RuneCountInString(message.Content)}
	}
	if err != nil {
		record.Error = safePayloadError(req, err)
	} else {
		record.StreamDurationMS = message.StreamDurationMS
	}
	// A completed provider attempt is observable even after caller cancellation.
	// The bounded, single delivery carries no run credential from its context.
	reportCtx, cancel := context.WithTimeout(context.Background(), payloadReportTimeout)
	defer cancel()
	if reportErr := c.Observe(reportCtx, record); reportErr != nil {
		log.Printf("runner payload observation failed: %T", reportErr)
	}
}

func safeProviderURL(raw string) string {
	parsed, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	parsed.User = nil
	parsed.RawQuery, parsed.Fragment, parsed.RawFragment = "", "", ""
	parsed.ForceQuery = false
	return parsed.String()
}

func safePayloadError(req Request, err error) string {
	clean := redactProviderError(req, err).Error()
	if req.URL != "" {
		clean = strings.ReplaceAll(clean, req.URL, safeProviderURL(req.URL))
	}
	if parsed, parseErr := url.Parse(req.URL); parseErr == nil {
		secrets := []string{}
		if parsed.User != nil {
			password, _ := parsed.User.Password()
			secrets = append(secrets, parsed.User.Username(), password)
		}
		for _, values := range parsed.Query() {
			secrets = append(secrets, values...)
		}
		secrets = append(secrets, parsed.Fragment)
		sort.Slice(secrets, func(i, j int) bool { return len(secrets[i]) > len(secrets[j]) })
		for _, secret := range secrets {
			if secret != "" {
				clean = strings.ReplaceAll(clean, secret, "[redacted]")
				clean = strings.ReplaceAll(clean, url.QueryEscape(secret), "[redacted]")
				clean = strings.ReplaceAll(clean, url.PathEscape(secret), "[redacted]")
			}
		}
	}
	// Error metadata is bounded; the request body stays in its separate file.
	if len(clean) > 4096 {
		runes := []rune(clean)
		if len(runes) > 4096 {
			clean = string(runes[:4096])
		}
	}
	return clean
}

func referencePayload(value any, refs map[string]string) any {
	switch value := value.(type) {
	case string:
		if reference, ok := refs[value]; ok {
			return reference
		}
		return value
	case []any:
		result := make([]any, len(value))
		for i, item := range value {
			result[i] = referencePayload(item, refs)
		}
		return result
	case map[string]any:
		result := make(map[string]any, len(value))
		for key, item := range value {
			result[key] = referencePayload(item, refs)
		}
		return result
	default:
		return value
	}
}
