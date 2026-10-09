// Package llm sends OpenAI-compatible streaming chat requests for the runner.
package llm

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/observability"
)

var ErrIdle = errors.New("LLM produced no output before the idle timeout")
var ErrContextLengthExceeded = errors.New("LLM context length exceeded")

var errIncompleteStream = errors.New("LLM stream ended without DONE or finish_reason")
var errEmptyResponse = errors.New("LLM returned an empty response (no content or tool calls)")

const responseMaxRetries = 3

type ToolCall struct {
	ID       string `json:"id"`
	Type     string `json:"type"`
	Function struct {
		Name      string `json:"name"`
		Arguments string `json:"arguments"`
	} `json:"function"`
}

type Message struct {
	FinishReason     string           `json:"-"`
	Role             string           `json:"role"`
	Content          string           `json:"content"`
	ToolCalls        []ToolCall       `json:"tool_calls,omitempty"`
	Reasoning        string           `json:"_reasoning,omitempty"`
	ReasoningDetails []map[string]any `json:"_reasoning_details,omitempty"`
	Usage            map[string]any   `json:"_usage,omitempty"`
	Blocks           []ResponseBlock  `json:"_blocks,omitempty"`
	Model            string           `json:"model,omitempty"`
	StartedAt        string           `json:"_started_at,omitempty"`
	DurationMS       *int64           `json:"_duration_ms,omitempty"`
	FirstTokenMS     *int64           `json:"_first_token_ms,omitempty"`
	StreamDurationMS *int64           `json:"_stream_duration_ms,omitempty"`
	Error            bool             `json:"_error,omitempty"`
	Interrupted      bool             `json:"_interrupted,omitempty"`
	ErrorMessage     string           `json:"_error_message,omitempty"`
}

type DeltaEvent struct {
	Type           string `json:"type,omitempty"`
	Content        string `json:"content,omitempty"`
	ID             string `json:"id,omitempty"`
	Name           string `json:"name,omitempty"`
	ArgumentsDelta string `json:"arguments_delta,omitempty"`
	FirstTokenMS   *int64 `json:"first_token_ms,omitempty"`
	StartedAt      string `json:"started_at,omitempty"`
	Model          string `json:"model,omitempty"`
	Reset          bool   `json:"-"`
}

type Request struct {
	VisionOverrideEpoch string
	ModelAuthMode       string
	URL                 string
	APIKey              string
	Model               string
	Messages            []any
	Tools               []any
	Headers             map[string]string
	ExtraBody           map[string]any
	MaxTokens           *int
	MaxTokensField      string
	ToolChoice          string
	Temperature         *float64
	TopP                *float64
	ThinkingParams      map[string]any
	ReasoningFallbacks  []ReasoningFallback
	PayloadImageRefs    map[string]string
	StreamUsage         bool
	// RequestTimeout bounds inactivity within each attempt. Zero defaults to 300s.
	RequestTimeout time.Duration
	// TLS verification is disabled only by an explicit false.
	VerifyTLS *bool
}

type Client struct {
	HTTP        *http.Client
	IdleTimeout time.Duration
	Observe     func(context.Context, Attempt) error

	insecureHTTPOnce  sync.Once
	insecureHTTP      *http.Client
	insecureHTTPError error
}

func New() *Client {
	return &Client{HTTP: &http.Client{
		// Keep provider credentials and request bodies at the configured URL.
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		Transport: &http.Transport{
			Proxy: http.ProxyFromEnvironment,
			// Bound connection setup separately from a long provider response.
			DialContext:         (&net.Dialer{Timeout: 10 * time.Second}).DialContext,
			TLSHandshakeTimeout: 10 * time.Second,
			ForceAttemptHTTP2:   true,
			MaxIdleConns:        300, MaxIdleConnsPerHost: 300, IdleConnTimeout: 90 * time.Second,
		},
	}, IdleTimeout: 15 * time.Minute}
}

func (c *Client) httpClient(verifyTLS *bool) (*http.Client, error) {
	base := c.HTTP
	if base == nil {
		base = http.DefaultClient
	}
	if verifyTLS == nil || *verifyTLS {
		return base, nil
	}
	// Configure one reusable opt-out transport without changing the verified
	// client's transport or TLS config while other requests are using them.
	c.insecureHTTPOnce.Do(func() {
		roundTripper := base.Transport
		if roundTripper == nil {
			roundTripper = http.DefaultTransport
		}
		transport, ok := roundTripper.(*http.Transport)
		if !ok {
			c.insecureHTTPError = fmt.Errorf("cannot disable TLS verification for HTTP transport %T", roundTripper)
			return
		}
		transport = transport.Clone()
		if transport.TLSClientConfig == nil {
			transport.TLSClientConfig = &tls.Config{}
		}
		transport.TLSClientConfig.InsecureSkipVerify = true // Explicit provider configuration.
		client := *base
		client.Transport = transport
		c.insecureHTTP = &client
	})
	return c.insecureHTTP, c.insecureHTTPError
}

// Complete gives transient provider failures one shared retry budget, with
// 1/2/4 second backoff. A retried attempt is discarded and its overlay reset.
// A final failure returns only that attempt's partial message for the loop to
// persist as failed/interrupted without executing any unfinished tool calls.
func (c *Client) Complete(ctx context.Context, req Request, onDelta func(DeltaEvent)) (Message, error) {
	observability.LLMStart()
	defer observability.LLMEnd()
	started := time.Now()
	reasoningFallbackUsed := false
	nonStreamFallbackUsed := false
	for attempt := 0; ; attempt++ {
		attemptStarted := time.Now()
		var captured attemptRequest
		message, err := c.completeOnce(ctx, req, onDelta, started, &captured, nonStreamFallbackUsed)
		if ctx.Err() != nil {
			err = ctx.Err()
		} else if err == nil && message.Content == "" && len(message.ToolCalls) == 0 {
			// Match the provider contract before repairing Qwen inline tools:
			// reasoning by itself is not a usable completed response.
			err = errEmptyResponse
		}
		c.observeAttempt(ctx, req, captured, message, err, attemptStarted, attempt, reasoningFallbackUsed)
		if ctx.Err() != nil {
			err = ctx.Err()
		}
		if err != nil && ctx.Err() == nil && attempt < responseMaxRetries && !nonStreamFallbackUsed && needsNonStreamFallback(err) {
			nonStreamFallbackUsed = true
			observability.LLMRetry()
			if onDelta != nil {
				onDelta(DeltaEvent{Reset: true})
			}
			continue
		}
		if err != nil && ctx.Err() == nil && attempt < responseMaxRetries && !reasoningFallbackUsed {
			if params, ok := reasoningFallback(req.ReasoningFallbacks, err); ok {
				req.ThinkingParams = params
				reasoningFallbackUsed = true
				observability.LLMRetry()
				if onDelta != nil {
					onDelta(DeltaEvent{Reset: true})
				}
				continue
			}
		}
		if err != nil && ctx.Err() == nil && attempt < responseMaxRetries && retryableProviderError(err) {
			timer := time.NewTimer(time.Second << attempt)
			select {
			case <-ctx.Done():
			case <-timer.C:
			}
			timer.Stop()
			if ctx.Err() == nil {
				observability.LLMRetry()
				if onDelta != nil {
					onDelta(DeltaEvent{Reset: true})
				}
				continue
			}
			err = ctx.Err()
		}
		if err != nil {
			observability.LLMError()
		} else {
			message = patchQwen35InlineTools(message, req.Model, requestMessages(req))
		}
		return message, redactProviderError(req, err)
	}
}

type providerHTTPError struct {
	authMode string
	status   int
	message  string
}

func (e *providerHTTPError) Error() string {
	return fmt.Sprintf("LLM HTTP %d: %s", e.status, e.message)
}

func retryableProviderError(err error) bool {
	if errors.Is(err, context.Canceled) {
		return false
	}
	if errors.Is(err, ErrIdle) || errors.Is(err, errIncompleteStream) || errors.Is(err, errEmptyResponse) || errors.Is(err, context.DeadlineExceeded) || errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		return true
	}
	var status *providerHTTPError
	if errors.As(err, &status) {
		category := providerErrorCategory(status.status, status.message)
		return category == "rate_limit" || category == "upstream_unavailable"
	}
	// url.Error implements net.Error even for invalid URLs and certificate
	// failures. Inspect its cause rather than retrying every HTTP client error.
	var requestError *url.Error
	if errors.As(err, &requestError) {
		err = requestError.Err
	}
	var certificateError *tls.CertificateVerificationError
	var tlsHeaderError tls.RecordHeaderError
	if errors.As(err, &certificateError) || errors.As(err, &tlsHeaderError) {
		return false
	}
	var networkError net.Error
	return errors.As(err, &networkError)
}

type redactedProviderError struct {
	message string
	cause   error
}

func (e redactedProviderError) Error() string { return e.message }
func (e redactedProviderError) Unwrap() error { return e.cause }

func redactProviderError(req Request, err error) error {
	if err == nil {
		return nil
	}
	secrets := []string{req.APIKey}
	for _, value := range req.Headers {
		// Provider authentication may use any configured header name. Redact
		// its value only in diagnostics; classifiers still inspect the cause.
		secrets = append(secrets, value)
		if parts := strings.Fields(value); len(parts) == 2 {
			secrets = append(secrets, parts[1])
		}
	}
	sort.Slice(secrets, func(i, j int) bool { return len(secrets[i]) > len(secrets[j]) })
	var replacements []string
	for _, secret := range secrets {
		if secret != "" {
			replacements = append(replacements, secret, "[redacted]")
		}
	}
	clean := strings.NewReplacer(replacements...).Replace(err.Error())
	if clean == err.Error() {
		return err
	}
	return redactedProviderError{message: clean, cause: err}
}

func (c *Client) completeOnce(ctx context.Context, req Request, onDelta func(DeltaEvent), started time.Time, captured *attemptRequest, nonStream bool) (result Message, resultErr error) {
	if err := ctx.Err(); err != nil {
		return Message{}, err
	}
	if req.URL == "" || req.Model == "" {
		return Message{}, errors.New("LLM URL and model are required")
	}
	payload := map[string]any{
		"model": req.Model, "messages": req.Messages, "tools": req.Tools, "stream": !nonStream,
	}
	if req.StreamUsage && !nonStream {
		payload["stream_options"] = map[string]any{"include_usage": true}
	}
	if len(req.Tools) == 0 {
		delete(payload, "tools")
	} else if req.ToolChoice != "" && req.ToolChoice != "omit" {
		payload["tool_choice"] = req.ToolChoice
	}
	if req.MaxTokens != nil && *req.MaxTokens > 0 {
		field := req.MaxTokensField
		if field == "" {
			field = "max_tokens"
		}
		payload[field] = *req.MaxTokens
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
		// Preserve the administrator's final override, as in the Python
		// request builder, including the explicit non-stream fallback.
		payload[key] = value
	}
	streaming := payload["stream"] != false
	body, err := json.Marshal(payload)
	if err != nil {
		return Message{}, err
	}
	if c.Observe != nil {
		captured.body, captured.model = body, req.Model
		if model, ok := payload["model"].(string); ok {
			captured.model = model
		}
		if len(req.PayloadImageRefs) > 0 {
			captured.body, _ = json.Marshal(referencePayload(payload, req.PayloadImageRefs))
		}
	}
	streamCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	timeout, timeoutErr := c.inactivityTimeout(req.RequestTimeout)
	var mu sync.Mutex
	stalled, completed := false, false
	deadline := time.Now().Add(timeout)
	var timer *time.Timer
	mu.Lock()
	timer = time.AfterFunc(timeout, func() {
		mu.Lock()
		defer mu.Unlock()
		if completed || stalled {
			return
		}
		// Reset can race an already queued callback. Recheck progress under
		// the same lock before cancelling a still-active provider request.
		if remaining := time.Until(deadline); remaining > 0 {
			timer.Reset(remaining)
			return
		}
		stalled = true
		cancel()
	})
	mu.Unlock()
	defer func() {
		mu.Lock()
		defer mu.Unlock()
		completed = true
		timer.Stop()
		if ctx.Err() != nil {
			resultErr = ctx.Err()
		} else if stalled {
			resultErr = timeoutErr
		}
	}()
	progress := func() {
		mu.Lock()
		defer mu.Unlock()
		if !stalled && !completed {
			deadline = time.Now().Add(timeout)
			timer.Reset(timeout)
		}
	}
	streamCtx = httptrace.WithClientTrace(streamCtx, &httptrace.ClientTrace{
		WroteRequest: func(info httptrace.WroteRequestInfo) {
			if info.Err == nil {
				progress()
			}
		},
		GotFirstResponseByte: progress,
	})
	request, err := http.NewRequestWithContext(streamCtx, http.MethodPost, strings.TrimRight(req.URL, "/")+"/chat/completions", bytes.NewReader(body))
	if err != nil {
		return Message{}, err
	}
	request.Body = progressReadCloser{ReadCloser: request.Body, progress: progress}
	getBody := request.GetBody
	request.GetBody = func() (io.ReadCloser, error) {
		body, err := getBody()
		if err != nil {
			return nil, err
		}
		return progressReadCloser{ReadCloser: body, progress: progress}, nil
	}
	request.Header.Set("Content-Type", "application/json")
	if streaming {
		request.Header.Set("Accept", "text/event-stream")
	} else {
		request.Header.Set("Accept", "application/json")
	}
	if req.APIKey != "" {
		request.Header.Set("Authorization", "Bearer "+req.APIKey)
	}
	for name, value := range providerHeaders(ctx, req.Headers) {
		request.Header.Set(name, value)
	}
	captured.url, captured.id = request.URL.String(), request.Header.Get("x-client-request-id")
	client, err := c.httpClient(req.VerifyTLS)
	if err != nil {
		return Message{}, err
	}
	response, err := client.Do(request)
	if err != nil {
		return Message{}, err
	}
	progress()
	response.Body = progressReadCloser{ReadCloser: response.Body, progress: progress}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(response.Body, 4096))
		message := strings.TrimSpace(string(body))
		return Message{}, providerResponseError(req, response.StatusCode, message)
	}
	reader := bufio.NewReader(response.Body)
	// A few OpenAI-compatible gateways return a JSON completion despite a
	// streaming request. Detect the actual envelope, even without its header.
	for {
		first, peekErr := reader.Peek(1)
		if peekErr != nil || !strings.ContainsRune(" \t\r\n", rune(first[0])) {
			break
		}
		_, _ = reader.ReadByte()
	}
	first, _ := reader.Peek(1)
	if !streaming || (len(first) == 1 && first[0] == '{') {
		message, completionErr := readCompletion(reader, req, started, onDelta, captured, streaming)
		return message, completionErr
	}
	stream := newStreamAccumulator(req.Model, started, onDelta, requestMessages(req))
	scanner := bufio.NewScanner(reader)
	scanner.Buffer(make([]byte, 4096), 4<<20)
	finished := false
	for scanner.Scan() {
		line := scanner.Text()
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if data == "[DONE]" {
			return stream.finish(time.Now())
		}
		var frame struct {
			Error   json.RawMessage `json:"error"`
			Usage   map[string]any  `json:"usage"`
			Choices []struct {
				FinishReason string `json:"finish_reason"`
				Delta        struct {
					Content string `json:"content"`
					responseReasoning
					ToolCalls []struct {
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
			message, _ := stream.finish(time.Now())
			return message, fmt.Errorf("invalid LLM stream frame: %w", err)
		}
		if len(frame.Error) > 0 && string(frame.Error) != "null" {
			message, _ := stream.finish(time.Now())
			return message, providerResponseError(req, response.StatusCode, data)
		}
		if len(frame.Usage) > 0 {
			stream.message.Usage = frame.Usage
		}
		if len(frame.Choices) == 0 {
			continue
		}
		finished = finished || frame.Choices[0].FinishReason != ""
		if frame.Choices[0].FinishReason != "" {
			captured.finishReason = frame.Choices[0].FinishReason
			stream.message.FinishReason = frame.Choices[0].FinishReason
		}
		delta := frame.Choices[0].Delta
		stream.appendReasoning(delta.values(), delta.ReasoningDetails)
		if delta.Content != "" {
			observability.LLMDelta(len([]rune(delta.Content)))
			stream.appendText("text", delta.Content)
		}
		for _, part := range delta.ToolCalls {
			stream.appendTool(part.Index, part.ID, part.Type, part.Function.Name, part.Function.Arguments)
		}
	}
	message, _ := stream.finish(time.Now())
	if err = scanner.Err(); err != nil {
		return message, err
	}
	if finished {
		return stream.finish(time.Now())
	}
	return message, errIncompleteStream
}

func contextOverflowResponse(status int, body string) bool {
	value := errorDetails(body)
	if strings.EqualFold(value.Code, "context_length_exceeded") &&
		(status == http.StatusBadRequest || strings.EqualFold(value.Type, "invalid_request_error")) {
		return true
	}
	if status != http.StatusBadRequest {
		return false
	}
	message := strings.ToLower(value.Message)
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

func (c *Client) inactivityTimeout(requestTimeout time.Duration) (time.Duration, error) {
	if requestTimeout <= 0 {
		requestTimeout = 300 * time.Second
	}
	idle := c.IdleTimeout
	if idle <= 0 {
		idle = 15 * time.Minute
	}
	if idle < requestTimeout {
		return idle, ErrIdle
	}
	return requestTimeout, context.DeadlineExceeded
}

// Observe bytes before SSE/JSON buffering so partial frames keep the attempt
// alive. Upload reads measure bytes supplied to net/http, not socket writes.
type progressReadCloser struct {
	io.ReadCloser
	progress func()
}

func (r progressReadCloser) Read(p []byte) (int, error) {
	n, err := r.ReadCloser.Read(p)
	if n > 0 {
		r.progress()
	}
	return n, err
}
