// Package llm sends OpenAI-compatible streaming chat requests for the runner.
package llm

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/observability"
)

var ErrIdle = errors.New("LLM produced no output before the idle timeout")
var ErrContextLengthExceeded = errors.New("LLM context length exceeded")

type ToolCall struct {
	ID       string `json:"id"`
	Type     string `json:"type"`
	Function struct {
		Name      string `json:"name"`
		Arguments string `json:"arguments"`
	} `json:"function"`
}

type Message struct {
	Role      string         `json:"role"`
	Content   string         `json:"content"`
	ToolCalls []ToolCall     `json:"tool_calls,omitempty"`
	Reasoning string         `json:"_reasoning,omitempty"`
	Usage     map[string]any `json:"_usage,omitempty"`
}

type DeltaEvent struct {
	Content string
	Reset   bool
}

type Request struct {
	URL            string
	APIKey         string
	Model          string
	Messages       []any
	Tools          []any
	Headers        map[string]string
	ExtraBody      map[string]any
	MaxTokens      *int
	Temperature    *float64
	TopP           *float64
	ThinkingParams map[string]any
	StreamUsage    bool
}

type Client struct {
	HTTP        *http.Client
	IdleTimeout time.Duration
}

func New() *Client {
	return &Client{HTTP: &http.Client{Transport: &http.Transport{
		MaxIdleConns: 300, MaxIdleConnsPerHost: 300, IdleConnTimeout: 90 * time.Second,
	}}, IdleTimeout: 15 * time.Minute}
}

// Complete retries exactly once when a provider leaves the stream idle. A
// caller receives complete messages only, so an abandoned attempt cannot
// create half a durable assistant message.
func (c *Client) Complete(ctx context.Context, req Request, onDelta func(DeltaEvent)) (Message, error) {
	observability.LLMStart()
	defer observability.LLMEnd()
	for attempt := 0; attempt < 2; attempt++ {
		message, err := c.completeOnce(ctx, req, onDelta)
		if !errors.Is(err, ErrIdle) || attempt == 1 {
			if err != nil {
				observability.LLMError()
			}
			return message, err
		}
		observability.LLMRetry()
		if onDelta != nil {
			onDelta(DeltaEvent{Reset: true})
		}
	}
	return Message{}, ErrIdle
}

func (c *Client) completeOnce(ctx context.Context, req Request, onDelta func(DeltaEvent)) (Message, error) {
	if req.URL == "" || req.Model == "" {
		return Message{}, errors.New("LLM URL and model are required")
	}
	payload := map[string]any{
		"model": req.Model, "messages": req.Messages, "tools": req.Tools, "stream": true,
	}
	if req.StreamUsage {
		payload["stream_options"] = map[string]any{"include_usage": true}
	}
	if len(req.Tools) == 0 {
		delete(payload, "tools")
	}
	if req.MaxTokens != nil && *req.MaxTokens > 0 {
		payload["max_tokens"] = *req.MaxTokens
	}
	if req.Temperature != nil {
		payload["temperature"] = *req.Temperature
	}
	if req.TopP != nil {
		payload["top_p"] = *req.TopP
	}
	for key, value := range req.ThinkingParams {
		payload[key] = value
	}
	for key, value := range req.ExtraBody {
		if key == "model" || key == "messages" || key == "tools" || key == "stream" {
			continue
		}
		payload[key] = value
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return Message{}, err
	}
	streamCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	idle := c.IdleTimeout
	if idle <= 0 {
		idle = 15 * time.Minute
	}
	var mu sync.Mutex
	stalled := false
	timer := time.AfterFunc(idle, func() {
		mu.Lock()
		stalled = true
		mu.Unlock()
		cancel()
	})
	defer timer.Stop()
	request, err := http.NewRequestWithContext(streamCtx, http.MethodPost, strings.TrimRight(req.URL, "/")+"/chat/completions", bytes.NewReader(body))
	if err != nil {
		return Message{}, err
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Accept", "text/event-stream")
	if req.APIKey != "" {
		request.Header.Set("Authorization", "Bearer "+req.APIKey)
	}
	for name, value := range req.Headers {
		request.Header.Set(name, value)
	}
	started := time.Now()
	response, err := c.HTTP.Do(request)
	if err != nil {
		return Message{}, idleError(ctx, &mu, &stalled, err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(response.Body, 4096))
		message := strings.TrimSpace(string(body))
		if response.StatusCode == http.StatusBadRequest && contextOverflowResponse(message) {
			return Message{}, fmt.Errorf("%w: %s", ErrContextLengthExceeded, message)
		}
		return Message{}, fmt.Errorf("LLM HTTP %d: %s", response.StatusCode, message)
	}
	message := Message{Role: "assistant"}
	firstDelta := false
	calls := make(map[int]*ToolCall)
	scanner := bufio.NewScanner(response.Body)
	scanner.Buffer(make([]byte, 4096), 4<<20)
	for scanner.Scan() {
		line := scanner.Text()
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if data == "[DONE]" {
			for index := 0; index < len(calls); index++ {
				if call := calls[index]; call != nil {
					message.ToolCalls = append(message.ToolCalls, *call)
				}
			}
			return message, nil
		}
		var frame struct {
			Usage   map[string]any `json:"usage"`
			Choices []struct {
				Delta struct {
					Content          string `json:"content"`
					ReasoningContent string `json:"reasoning_content"`
					Reasoning        string `json:"reasoning"`
					Thinking         string `json:"thinking"`
					ToolCalls        []struct {
						Index    int    `json:"index"`
						ID       string `json:"id"`
						Type     string `json:"type"`
						Function struct {
							Name      string `json:"name"`
							Arguments string `json:"arguments"`
						} `json:"function"`
					} `json:"tool_calls"`
				} `json:"delta"`
			} `json:"choices"`
		}
		if err = json.Unmarshal([]byte(data), &frame); err != nil {
			return Message{}, fmt.Errorf("invalid LLM stream frame: %w", err)
		}
		timer.Reset(idle)
		if len(frame.Usage) > 0 {
			message.Usage = frame.Usage
		}
		if len(frame.Choices) == 0 {
			continue
		}
		delta := frame.Choices[0].Delta
		for _, value := range []string{delta.ReasoningContent, delta.Reasoning, delta.Thinking} {
			if value != "" {
				message.Reasoning += value
				break
			}
		}
		if delta.Content != "" {
			if !firstDelta {
				observability.FirstDelta(time.Since(started))
				firstDelta = true
			}
			observability.LLMDelta(len([]rune(delta.Content)))
			message.Content += delta.Content
			if onDelta != nil {
				onDelta(DeltaEvent{Content: delta.Content})
			}
		}
		for _, part := range delta.ToolCalls {
			call := calls[part.Index]
			if call == nil {
				call = &ToolCall{Type: "function"}
				calls[part.Index] = call
			}
			if part.ID != "" {
				call.ID = part.ID
			}
			if part.Type != "" {
				call.Type = part.Type
			}
			if part.Function.Name != "" {
				call.Function.Name = part.Function.Name
			}
			call.Function.Arguments += part.Function.Arguments
		}
	}
	if err = scanner.Err(); err != nil {
		return Message{}, idleError(ctx, &mu, &stalled, err)
	}
	return Message{}, errors.New("LLM stream ended without DONE")
}

func contextOverflowResponse(body string) bool {
	var value struct {
		Error struct {
			Code    string `json:"code"`
			Type    string `json:"type"`
			Message string `json:"message"`
		} `json:"error"`
	}
	_ = json.Unmarshal([]byte(body), &value)
	if strings.EqualFold(value.Error.Code, "context_length_exceeded") {
		return true
	}
	message := strings.ToLower(value.Error.Message)
	if message == "" {
		message = strings.ToLower(body)
	}
	for _, keyword := range []string{"context length", "maximum context length", "context_length_exceeded"} {
		if strings.Contains(message, keyword) {
			return true
		}
	}
	if strings.Contains(message, "too long") {
		for _, keyword := range []string{"token", "context", "prompt", "message"} {
			if strings.Contains(message, keyword) {
				return true
			}
		}
	}
	return false
}

func idleError(ctx context.Context, mu *sync.Mutex, stalled *bool, err error) error {
	mu.Lock()
	wasIdle := *stalled
	mu.Unlock()
	if wasIdle && ctx.Err() == nil {
		return ErrIdle
	}
	return err
}
