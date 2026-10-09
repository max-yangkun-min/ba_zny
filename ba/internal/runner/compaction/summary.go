package compaction

import (
	"context"
	"errors"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
)

// summarize only splits after a provider rejects the input. This uses the
// actual model limit rather than trusting a text estimate or a stale window.
// Partial summaries never enter the session history.
func summarize(ctx context.Context, model Model, request llm.Request, text, instructions string, window, depth int) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if depth > 0 {
		// Leave room for input and for merging two partial summaries. Preserve all
		// other frozen provider settings, including the output field name.
		output := max(1, min(4096, window/8))
		if request.MaxTokens != nil && *request.MaxTokens > 0 {
			output = min(output, *request.MaxTokens)
		}
		request.MaxTokens = &output
		// The generic client applies ExtraBody last. Clamp request-local
		// output overrides too, without mutating administrator settings.
		extra := make(map[string]any, len(request.ExtraBody))
		for key, value := range request.ExtraBody {
			if key == "max_tokens" || key == "max_completion_tokens" {
				var limit float64
				switch number := value.(type) {
				case float64:
					limit = number
				case int:
					limit = float64(number)
				}
				if limit > float64(output) {
					value = output
				}
			}
			extra[key] = value
		}
		request.ExtraBody = extra
	}
	messages, err := llm.NormalizeMessages([]any{
		map[string]any{"role": "system", "content": summarySystem},
		map[string]any{"role": "user", "content": "<conversation>\n" + text + "\n</conversation>\n\n" + instructions},
	}, llm.MessageOptions{})
	if err != nil {
		return "", err
	}
	request.Messages = messages
	for attempt := 0; attempt < 3; attempt++ {
		answer, err := model.Complete(ctx, request, nil)
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		if errors.Is(err, llm.ErrContextLengthExceeded) {
			runes := []rune(text)
			// Bound failed recovery when the provider cannot even accept the fixed
			// prompt, or reports overflow for every request.
			if depth >= 8 || len(runes) < 1024 {
				return "", err
			}
			midpoint := len(runes) / 2
			left, splitErr := summarize(ctx, model, request, string(runes[:midpoint]), instructions, window, depth+1)
			if splitErr != nil {
				return "", splitErr
			}
			right, splitErr := summarize(ctx, model, request, string(runes[midpoint:]), instructions, window, depth+1)
			if splitErr != nil {
				return "", splitErr
			}
			merged := "[早期对话摘要]\n" + left + "\n[后续对话摘要]\n" + right
			if len([]rune(merged)) >= len(runes) {
				return "", err
			}
			return summarize(ctx, model, request, merged, instructions, window, depth+1)
		}
		if err != nil {
			return "", err
		}
		if answer.FinishReason == "length" {
			return "", errors.New("摘要达到输出上限，未完成整理")
		}
		if summary := strings.TrimSpace(answer.Content); summary != "" {
			return summary, nil
		}
	}
	return "", errors.New("模型返回了空摘要")
}
