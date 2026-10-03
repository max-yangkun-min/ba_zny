package serverapi

import (
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"time"
)

// Request applies the frozen policy to every runner-owned LLM call. Credentials
// and conversation inputs remain request-local and are never part of policy.
func (p Provider) Request(request llm.Request) llm.Request {
	request.Model = p.Model
	request.ModelAuthMode = p.ModelAuthMode
	request.VisionOverrideEpoch = p.VisionOverrideEpoch
	request.MaxTokens, request.Temperature, request.TopP = p.MaxTokens, p.Temperature, p.TopP
	request.MaxTokensField, request.ToolChoice = p.MaxTokensField, p.ToolChoice
	request.ThinkingParams, request.StreamUsage = p.ThinkingParams, p.SupportsStreamUsage
	request.ReasoningFallbacks = p.ReasoningFallbacks
	request.VerifyTLS = p.VerifyTLS
	request.RequestTimeout = time.Duration(p.RequestTimeoutSeconds * float64(time.Second))
	return request
}

func (p Provider) MessageOptions(apiBase string) llm.MessageOptions {
	return llm.MessageOptions{ReplayReasoning: p.RequiresReasoningReplay,
		ReplayReasoningDetails: p.ReplayReasoningDetails,
		ToolResultImageMode:    p.ToolResultImageMode,
		ReasoningContent:       p.ReplayAssistantReasoningContent, SupportsVision: p.SupportsVision && llm.ModelSupportsImageInput(apiBase, p.Model, p.VisionOverrideEpoch)}
}
