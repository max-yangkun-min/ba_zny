package compaction

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

// FitRequest is a model-local projection. Source history is never truncated;
// callers may cache the completed projection and rebuild it after a crash.
func FitRequest(ctx context.Context, request llm.Request, window int, model Model) (llm.Request, error) {
	if window <= 0 {
		return request, nil
	}
	output := min(4096, max(1, window/4))
	explicitOutput := false
	if request.MaxTokens != nil && *request.MaxTokens > 0 {
		output = min(max(1, window/2), *request.MaxTokens)
		explicitOutput = true
	}
	for _, key := range []string{"max_tokens", "max_completion_tokens"} {
		limit := 0
		switch value := request.ExtraBody[key].(type) {
		case int:
			limit = value
		case float64:
			limit = int(value)
		}
		if limit > 0 {
			output = min(max(1, window/2), limit)
			explicitOutput = true
		}
	}
	if explicitOutput {
		request.MaxTokens = &output
	}
	extra := make(map[string]any, len(request.ExtraBody))
	for key, value := range request.ExtraBody {
		extra[key] = value
	}
	for _, key := range []string{"max_tokens", "max_completion_tokens"} {
		if _, ok := extra[key]; ok {
			extra[key] = output
		}
	}
	request.ExtraBody = extra
	available := window - output - max(64, window/20)
	items := func(messages []any) []item {
		result := make([]item, 0, len(messages))
		for _, raw := range messages {
			if message, ok := raw.(map[string]any); ok {
				result = append(result, item{message: message})
			}
		}
		return result
	}
	toolTokens := 0
	for _, tool := range request.Tools {
		raw, _ := json.Marshal(tool)
		toolTokens += max(1, len([]rune(string(raw)))/3)
	}
	systems := []any{}
	conversation := []any{}
	for _, raw := range request.Messages {
		if m, ok := raw.(map[string]any); ok && m["role"] == "system" {
			systems = append(systems, raw)
		} else {
			conversation = append(conversation, raw)
		}
	}
	fixed := roughTokensWithVision(items(systems), true) + toolTokens
	if fixed >= available {
		return request, errors.New("当前模型的上下文窗口无法容纳任务说明和工具，请选择窗口更大的模型")
	}
	count := func(messages []any) int { return roughTokensWithVision(items(messages), true) }
	if fixed+count(conversation) <= available {
		return request, nil
	}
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
	summaryRequest.Tools = nil
	// Reserve enough output for a long-history handoff, while keeping the
	// summary smaller than the target window and the final projection space.
	summaryOutput := min(max(1, window/8), max(1, (available-fixed-count(conversation[keep:]))/2))
	if explicitOutput {
		summaryOutput = min(summaryOutput, output)
	}
	summaryRequest.MaxTokens = &summaryOutput
	summaryRequest.ExtraBody = make(map[string]any, len(request.ExtraBody))
	for key, value := range request.ExtraBody {
		if key != "tool_choice" && key != "messages" && key != "tools" {
			summaryRequest.ExtraBody[key] = value
		}
	}
	for _, key := range []string{"max_tokens", "max_completion_tokens"} {
		if _, ok := summaryRequest.ExtraBody[key]; ok {
			summaryRequest.ExtraBody[key] = summaryOutput
		}
	}
	text := serializeConversation(items(conversation[:keep]))
	summary, err := summarize(ctx, model, summaryRequest, text, summaryInstructions, window, 0)
	if err != nil {
		return request, err
	}
	for attempt := 0; attempt < 3; attempt++ {
		projected := append([]any{map[string]any{"role": "user", "content": "<compaction-summary>\n" + summary + "\n</compaction-summary>"}}, conversation[keep:]...)
		if fixed+count(projected) <= available {
			request.Messages = append(append([]any(nil), systems...), projected...)
			return request, nil
		}
		if attempt == 2 {
			break
		}
		summaryOutput = max(1, summaryOutput/2)
		summaryRequest.MaxTokens = &summaryOutput
		for _, key := range []string{"max_tokens", "max_completion_tokens"} {
			if _, ok := summaryRequest.ExtraBody[key]; ok {
				summaryRequest.ExtraBody[key] = summaryOutput
			}
		}
		summary, err = summarize(ctx, model, summaryRequest, summary, summaryInstructions+"\n进一步缩短，保留用户目标、请求来源归属（主人本人 vs 外部事件/协作者）、限制、已完成证据与下一步。", window, 0)
		if err != nil {
			return request, err
		}
	}
	return request, errors.New("整理后的内容仍超出当前模型窗口，请选择窗口更大的模型")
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
