package llm

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/observability"
)

var errNonStreamResponse = errors.New("LLM returned a JSON completion for a streaming request")

type providerStreamError struct{ message string }

func (e *providerStreamError) Error() string { return "LLM stream error: " + e.message }

func needsNonStreamFallback(err error) bool {
	if errors.Is(err, errNonStreamResponse) {
		return true
	}
	var httpError *providerHTTPError
	var streamError *providerStreamError
	return (errors.As(err, &httpError) || errors.As(err, &streamError)) &&
		strings.Contains(strings.ToLower(err.Error()), "provider returned an empty response")
}

func readCompletion(reader io.Reader, model string, started time.Time, onDelta func(DeltaEvent), captured *attemptRequest, streaming bool) (Message, error) {
	var response struct {
		Error   json.RawMessage `json:"error"`
		Usage   map[string]any  `json:"usage"`
		Choices []struct {
			FinishReason string `json:"finish_reason"`
			Message      struct {
				Content          string           `json:"content"`
				ReasoningContent string           `json:"reasoning_content"`
				Reasoning        string           `json:"reasoning"`
				Thinking         string           `json:"thinking"`
				ReasoningDetails []map[string]any `json:"reasoning_details"`
				ToolCalls        []ToolCall       `json:"tool_calls"`
			} `json:"message"`
		} `json:"choices"`
	}
	if err := json.NewDecoder(reader).Decode(&response); err != nil {
		return Message{}, fmt.Errorf("invalid LLM JSON completion: %w", err)
	}
	if len(response.Error) > 0 && string(response.Error) != "null" {
		return Message{}, &providerStreamError{message: string(response.Error)}
	}
	if response.Choices == nil {
		return Message{}, errors.New("LLM JSON completion has no choices")
	}
	if streaming {
		// Keep usage/summary for this real attempt, without publishing a
		// response that will be replaced by the non-stream request.
		onDelta = nil
	}
	stream := newStreamAccumulator(model, started, onDelta)
	stream.message.Usage = response.Usage
	if len(response.Choices) > 0 {
		choice := response.Choices[0]
		captured.finishReason = choice.FinishReason
		message := choice.Message
		// Match the streaming boundary: reasoning alone is not a usable answer.
		if message.Content != "" || len(message.ToolCalls) > 0 {
			stream.appendReasoning([]string{message.ReasoningContent, message.Reasoning, message.Thinking}, message.ReasoningDetails)
			if message.Content != "" {
				observability.LLMDelta(len([]rune(message.Content)))
				stream.appendText("text", message.Content)
			}
			for index, call := range message.ToolCalls {
				stream.appendTool(index, call.ID, call.Type, call.Function.Name, call.Function.Arguments)
			}
		}
	}
	message, err := stream.finish(time.Now())
	if streaming {
		return message, errNonStreamResponse
	}
	return message, err
}
