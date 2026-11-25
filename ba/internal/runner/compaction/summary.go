package compaction

import (
	"context"
	"errors"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
)

var errSummaryLength = errors.New("摘要达到输出上限，未完成整理")
var errEmptySummary = errors.New("模型返回了空摘要")
var errSummaryTooLarge = errors.New("整理后的内容仍超出当前模型窗口，请选择窗口更大的模型")

// FailureMessage returns user guidance for recognized compaction and model failures.
func FailureMessage(err error) string {
	for _, cause := range []error{errSummaryLength, errEmptySummary, errSummaryTooLarge} {
		if errors.Is(err, cause) {
			return cause.Error()
		}
	}
	return llm.SafeProviderErrorMessage(err)
}

func summarize(ctx context.Context, model Model, request llm.Request, text, instructions string, window, depth int) (string, error) {
	identity := llm.CallIdentityFromContext(ctx)
	identity.CallRole = "compaction"
	ctx = llm.WithCallIdentity(ctx, identity)
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if depth > 0 {
		// Keep split handoffs proportional to the model window, respecting
		// any smaller output budget already chosen by the caller.
		output := max(1, window/8)
		if request.MaxTokens != nil && *request.MaxTokens > 0 {
			output = min(output, *request.MaxTokens)
		}
		request = withOutputLimit(request, output)
	}
	if summaryNeedsSplit(request, text, instructions, window) {
		return splitSummary(ctx, model, request, text, instructions, window, depth)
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
			return splitSummary(ctx, model, request, text, instructions, window, depth)
		}
		if err != nil {
			return "", err
		}
		if answer.FinishReason == "length" {
			return "", errSummaryLength
		}
		if summary := strings.TrimSpace(answer.Content); summary != "" {
			return summary, nil
		}
	}
	return "", errEmptySummary
}
