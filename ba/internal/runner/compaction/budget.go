package compaction

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

// RequestBudget measures the actual model request without making an LLM call.
// InputTokens and InputLimit use the same projection, tools and output reserve
// for durable compaction and the model-local fallback.
type RequestBudget struct {
	InputTokens, InputLimit, FixedTokens, OutputTokens int
	ExplicitOutput                                     bool
}

func requestItems(messages []any) []item {
	result := make([]item, 0, len(messages))
	for _, raw := range messages {
		if message, ok := raw.(map[string]any); ok {
			result = append(result, item{message: message})
		}
	}
	return result
}

func BudgetRequest(request llm.Request, window int) (llm.Request, RequestBudget) {
	output := min(4096, max(1, window/4))
	configured := outputTokenBudget(serverapi.Provider{MaxTokens: request.MaxTokens, MaxTokensField: request.MaxTokensField, ThinkingParams: request.ThinkingParams}, request.ExtraBody)
	explicitOutput := configured > 0
	if explicitOutput {
		output = min(max(1, window/2), configured)
		request = withOutputLimit(request, output)
	}
	available := window - output - max(64, window/20)
	toolTokens := request.ToolTokens
	if toolTokens == 0 {
		for _, tool := range request.Tools {
			raw, _ := json.Marshal(tool)
			toolTokens += max(1, len([]rune(string(raw)))/3)
		}
	}
	systems, conversation := splitRequestMessages(request.Messages)
	fixed := roughTokensWithVision(requestItems(systems), true) + toolTokens
	return request, RequestBudget{InputTokens: fixed + roughTokensWithVision(requestItems(conversation), true), InputLimit: available, FixedTokens: fixed, OutputTokens: output, ExplicitOutput: explicitOutput}
}

// withOutputLimit keeps overrides from silently undoing a summary's allowance.
func withOutputLimit(request llm.Request, output int) llm.Request {
	if configured := outputTokenBudget(serverapi.Provider{MaxTokens: request.MaxTokens, MaxTokensField: request.MaxTokensField, ThinkingParams: request.ThinkingParams}, request.ExtraBody); configured > 0 {
		output = min(output, configured)
	}
	request.MaxTokens = &output
	clamp := func(source map[string]any) map[string]any {
		if source == nil {
			return nil
		}
		copy := make(map[string]any, len(source))
		for key, value := range source {
			if key == "max_tokens" || key == "max_completion_tokens" || (request.MaxTokensField != "" && key == request.MaxTokensField) {
				value = output
			}
			copy[key] = value
		}
		return copy
	}
	request.ExtraBody = clamp(request.ExtraBody)
	request.ThinkingParams = clamp(request.ThinkingParams)
	return request
}

func splitRequestMessages(messages []any) (systems, conversation []any) {
	for _, raw := range messages {
		if m, ok := raw.(map[string]any); ok && m["role"] == "system" {
			systems = append(systems, raw)
		} else {
			conversation = append(conversation, raw)
		}
	}
	return
}

// FitRequest is a model-local projection. Source history is never truncated;
// callers may cache the completed projection and rebuild it after a crash.
func FitRequest(ctx context.Context, request llm.Request, window int, model Model) (llm.Request, error) {
	if window <= 0 {
		return request, nil
	}
	request, budget := BudgetRequest(request, window)
	request, _, err := FitBudgetedRequest(ctx, request, budget, window, model)
	return request, err
}

// FitBudgetedRequest reports whether fitting replaced the source messages.
func FitBudgetedRequest(ctx context.Context, request llm.Request, budget RequestBudget, window int, model Model) (llm.Request, bool, error) {
	output, explicitOutput := budget.OutputTokens, budget.ExplicitOutput
	available, fixed := budget.InputLimit, budget.FixedTokens
	if fixed >= available {
		return request, false, llm.RequestWindowTooSmall{Window: window, Personal: request.ModelAuthMode == llm.PersonalModelAuthMode}
	}
	if budget.InputTokens <= available {
		return request, false, nil
	}
	systems, conversation := splitRequestMessages(request.Messages)
	count := func(messages []any) int { return roughTokensWithVision(requestItems(messages), true) }
	// Leave ordinary requests with no configured limit to their provider. Once
	// fitting is necessary, bind output to the reserve used by this projection.
	request.MaxTokens = &output
	keep := len(conversation)
	// Keep a complete recent user exchange when it fits, never half a tool pair.
	for i := len(conversation) - 1; i >= 0; i-- {
		m, _ := conversation[i].(map[string]any)
		if m["role"] == "user" && count(conversation[i:]) < (available-fixed)/2 {
			keep = i
			break
		}
	}
	if keep == 0 {
		keep = len(conversation)
	}
	summaryRequest := request
	summaryRequest.Tools, summaryRequest.ToolTokens = nil, 0
	// Reserve enough output for a long-history handoff, while keeping the
	// summary smaller than the target window and the final projection space.
	summaryOutput := min(max(1, window/8), max(1, (available-fixed-count(conversation[keep:]))/2))
	if explicitOutput {
		summaryOutput = min(summaryOutput, output)
	}
	summaryRequest.ExtraBody = make(map[string]any, len(request.ExtraBody))
	for key, value := range request.ExtraBody {
		if key != "tool_choice" && key != "messages" && key != "tools" {
			summaryRequest.ExtraBody[key] = value
		}
	}
	// The default chat reserve is not a configured summary output limit.
	if !explicitOutput {
		summaryRequest.MaxTokens = nil
	}
	summaryRequest = withOutputLimit(summaryRequest, summaryOutput)
	text := serializeConversation(requestItems(conversation[:keep]))
	summary, err := summarize(ctx, model, summaryRequest, text, summaryInstructions, window, 0)
	if err != nil {
		return request, false, err
	}
	for attempt := 0; attempt < 3; attempt++ {
		projected := append([]any{map[string]any{"role": "user", "content": "<compaction-summary>\n" + summary + "\n</compaction-summary>"}}, conversation[keep:]...)
		if fixed+count(projected) <= available {
			request.Messages = append(append([]any(nil), systems...), projected...)
			return request, true, nil
		}
		if attempt == 2 {
			break
		}
		summaryOutput = max(1, summaryOutput/2)
		summaryRequest = withOutputLimit(summaryRequest, summaryOutput)
		summary, err = summarize(ctx, model, summaryRequest, summary, summaryInstructions+"\n进一步缩短，保留用户目标、请求来源归属（主人本人 vs 外部事件/协作者）、限制、已完成证据与下一步。", window, 0)
		if err != nil {
			return request, false, err
		}
	}
	return request, false, llm.RequestWindowTooSmall{Window: window, Personal: request.ModelAuthMode == llm.PersonalModelAuthMode}
}

func summaryNeedsSplit(request llm.Request, text, instructions string, window int) bool {
	output := min(4096, max(1, window/8))
	if configured := outputTokenBudget(serverapi.Provider{
		MaxTokens: request.MaxTokens, MaxTokensField: request.MaxTokensField, ThinkingParams: request.ThinkingParams,
	}, request.ExtraBody); configured > 0 {
		output = configured
	}
	fixed := len([]rune(summarySystem+instructions))/2 + 128 + output
	return len([]rune(text)) > max(512, (window-fixed)*2)
}

func splitSummary(ctx context.Context, model Model, request llm.Request, text, instructions string, window, depth int) (string, error) {
	runes := []rune(text)
	if depth >= 12 || len(runes) < 512 {
		return "", llm.ErrContextLengthExceeded
	}
	middle := len(runes) / 2
	left, err := summarize(ctx, model, request, string(runes[:middle]), instructions, window, depth+1)
	if err != nil {
		return "", err
	}
	right, err := summarize(ctx, model, request, string(runes[middle:]), instructions, window, depth+1)
	if err != nil {
		return "", err
	}
	merged := "[早期对话摘要]\n" + left + "\n[后续对话摘要]\n" + right
	if len([]rune(merged)) >= len(runes) || strings.TrimSpace(merged) == "" {
		return "", llm.ErrContextLengthExceeded
	}
	return summarize(ctx, model, request, merged, instructions, window, depth+1)
}
