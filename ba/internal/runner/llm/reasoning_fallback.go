package llm

import (
	"encoding/json"
	"errors"
	"regexp"
	"strings"
)

// ReasoningFallback is a server-compiled alternative, ranked by distance from
// the requested portable level. It contains no credentials or provider URL.
type ReasoningFallback struct {
	Value          string         `json:"value"`
	Preference     int            `json:"preference"`
	ThinkingParams map[string]any `json:"thinking_params"`
}

var validReasoningLevels = regexp.MustCompile(`(?i)valid levels?\s*:\s*(\[[^\]]*\]|[^\n]+)`)
var reasoningSentence = regexp.MustCompile(`[.!?]\s+[A-Za-z]`)
var reasoningConjunction = regexp.MustCompile(`(?i)\s+(?:and|or)\s+`)
var reasoningLeadingConjunction = regexp.MustCompile(`(?i)^(?:and|or)\s+`)

func reasoningFallback(options []ReasoningFallback, err error) (map[string]any, bool) {
	var response *providerHTTPError
	if len(options) == 0 || !errors.As(err, &response) || response.status != 400 {
		return nil, false
	}
	message := response.message
	var body map[string]any
	if json.Unmarshal([]byte(message), &body) == nil {
		if text, ok := body["error"].(string); ok {
			message = text
		}
		if nested, ok := body["error"].(map[string]any); ok {
			body = nested
		}
		if text, ok := body["message"].(string); ok {
			message = text
		}
	}
	match := validReasoningLevels.FindStringSubmatch(message)
	if len(match) < 2 {
		return nil, false
	}
	values := strings.Trim(strings.SplitN(match[1], ";", 2)[0], " []")
	if boundary := reasoningSentence.FindStringIndex(values); boundary != nil {
		values = values[:boundary[0]+1]
	}
	var best *ReasoningFallback
	var advertised string
	for _, item := range strings.Split(values, ",") {
		for _, part := range reasoningConjunction.Split(item, -1) {
			value := strings.Trim(strings.Trim(strings.TrimSpace(part), "'\""), ".!?")
			value = reasoningLeadingConjunction.ReplaceAllString(value, "")
			for i := range options {
				option := &options[i]
				// Portable names are case insensitive; custom wire values are
				// exact. Preserve the advertised spelling in the retry body.
				standard := strings.Contains("|minimal|low|medium|high|xhigh|max|", "|"+option.Value+"|")
				if value != option.Value && !(standard && strings.EqualFold(value, option.Value)) {
					continue
				}
				if best == nil || option.Preference < best.Preference {
					best, advertised = option, value
				}
			}
		}
	}
	if best == nil {
		return nil, false
	}
	params := make(map[string]any, len(best.ThinkingParams))
	for key, value := range best.ThinkingParams {
		params[key] = value
	}
	// These are the effort fields emitted by the existing Python dialect
	// compiler. No other thinking switches or administrator overrides change.
	if params["reasoning_effort"] == best.Value {
		params["reasoning_effort"] = advertised
	}
	if reasoning, ok := params["reasoning"].(map[string]any); ok && reasoning["effort"] == best.Value {
		copied := make(map[string]any, len(reasoning))
		for key, value := range reasoning {
			copied[key] = value
		}
		copied["effort"] = advertised
		params["reasoning"] = copied
	}
	return params, true
}
