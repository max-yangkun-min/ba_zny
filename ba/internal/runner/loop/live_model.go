package loop

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/compaction"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/redis/go-redis/v9"
)

type modelSource interface {
	ModelChoice(context.Context, serverapi.Lookup) (string, error)
	ResolveModel(context.Context, serverapi.Lookup) (serverapi.ModelConfig, error)
}

type liveModelKey struct{}
type modelMessagesKey struct{}

// Only the root writer can turn a Fit projection into a durable compaction.
type persistentFitKey struct{}

var errNeedsPersistentCompaction = errors.New("root request needs persistent compaction")

type messageProjectionOptions struct {
	replayReasoning, replayDetails, reasoningContent, vision bool
	toolResultImageMode                                      string
}

func messageOptions(p serverapi.Provider, apiBase string) messageProjectionOptions {
	options := p.MessageOptions(apiBase)
	return messageProjectionOptions{options.ReplayReasoning, options.ReplayReasoningDetails,
		options.ReasoningContent, options.SupportsVision, options.ToolResultImageMode}
}

type modelMessages struct {
	options messageProjectionOptions
	build   func(*llm.Request, serverapi.Provider, string) error
}

type modelProjectionKey struct {
	selection, loopName, callRole string
	options                       messageProjectionOptions
	window, outputTokens          int
	explicitOutput                bool
}

// One view belongs to the entire run, including all child loops. Changing it
// cancels model requests, never the tools that share their parent context.
type modelProjection struct {
	count     int
	digest    [32]byte
	messages  []any
	maxTokens *int
}

type liveModel struct {
	lastChecked time.Time
	subscribed  bool
	redis       redis.UniversalClient
	base        Model
	source      modelSource
	lookup      serverapi.Lookup
	mu          sync.Mutex
	refreshMu   sync.Mutex
	choice      string
	config      serverapi.ModelConfig
	changed     chan struct{}
	projections map[modelProjectionKey]modelProjection
}

func newLiveModel(base Model, server Server, lookup serverapi.Lookup, spec serverapi.RunSpec, credential serverapi.Credential) *liveModel {
	source, _ := server.(modelSource)
	checked := time.Time{}
	if spec.StartReason == "user" {
		checked = time.Now()
	}
	return &liveModel{lastChecked: checked, base: base, source: source, lookup: lookup, choice: spec.Model,
		config: serverapi.ModelConfig{Selection: spec.Model, Provider: spec.Provider, Credential: credential}, changed: make(chan struct{})}
}

func (m *liveModel) refresh(ctx context.Context) error {
	if m.source == nil {
		return nil
	}
	m.refreshMu.Lock()
	defer m.refreshMu.Unlock()
	if ctx.Err() != nil {
		return ctx.Err()
	}
	choice, err := m.source.ModelChoice(ctx, m.lookup)
	if err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.lastChecked = time.Now()
	if choice != "" && choice != m.choice {
		m.choice = choice
		close(m.changed)
		m.changed = make(chan struct{})
	}
	return nil
}

func (m *liveModel) snapshot(ctx context.Context) (serverapi.ModelConfig, <-chan struct{}, error) {
	m.mu.Lock()
	fresh := m.subscribed || time.Since(m.lastChecked) < time.Second
	m.mu.Unlock()
	if !fresh {
		_ = m.refresh(ctx)
	}
	if ctx.Err() != nil {
		return serverapi.ModelConfig{}, nil, ctx.Err()
	}
	for {
		m.mu.Lock()
		choice, config, changed := m.choice, m.config, m.changed
		m.mu.Unlock()
		if choice == config.Selection {
			return config, changed, nil
		}
		lookup := m.lookup
		var input map[string]json.RawMessage
		_ = json.Unmarshal(lookup.Input, &input)
		if input == nil {
			input = map[string]json.RawMessage{}
		}
		input["model_override"], _ = json.Marshal(choice)
		lookup.Input, _ = json.Marshal(input)
		fresh, err := m.source.ResolveModel(ctx, lookup)
		if err != nil {
			return fresh, changed, err
		}
		m.mu.Lock()
		if m.choice == choice {
			fresh.Selection = choice
			m.config = fresh
			m.mu.Unlock()
			return fresh, changed, nil
		}
		m.mu.Unlock()
	}
}

// runConfig applies the same live provider/credential pair to root, compaction
// and plan requests without changing each consumer's prompt or messages.
func (m *liveModel) runConfig(ctx context.Context, spec serverapi.RunSpec, credential serverapi.Credential) (serverapi.RunSpec, serverapi.Credential, error) {
	if m == nil {
		return spec, credential, nil
	}
	config, _, err := m.snapshot(ctx)
	if err != nil {
		return spec, credential, err
	}
	spec.Model, spec.Provider = config.Selection, config.Provider
	return spec, config.Credential, nil
}

func (m *liveModel) watch(ctx context.Context) {
	if m.source == nil {
		return
	}
	var messages <-chan any
	if m.redis != nil {
		sub := m.redis.Subscribe(ctx, "runner:model-changed")
		defer sub.Close()
		messages = sub.ChannelWithSubscriptions()
	}
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	setSubscribed := func(ready bool) {
		m.mu.Lock()
		m.subscribed = ready
		m.mu.Unlock()
	}
	defer setSubscribed(false)
	confirmed := false
	for {
		select {
		case <-ctx.Done():
			return
		case event, ok := <-messages:
			if !ok {
				messages, confirmed = nil, false
				setSubscribed(false)
				continue
			}
			switch event := event.(type) {
			case *redis.Subscription:
				// Reconcile after the initial acknowledgement and again
				// after reconnecting to cover changes missed while offline.
				confirmed = event.Kind == "subscribe"
				setSubscribed(confirmed && m.refresh(ctx) == nil)
			case *redis.Message:
				if event.Payload == m.lookup.SessionID {
					setSubscribed(m.refresh(ctx) == nil)
				}
			}
		case <-ticker.C:
			m.mu.Lock()
			subscribed := m.subscribed
			m.mu.Unlock()
			if !subscribed {
				setSubscribed(m.refresh(ctx) == nil && confirmed)
			}
		}
	}
}

var errModelChanged = errors.New("the user selected another model")

func (m *liveModel) Complete(ctx context.Context, original llm.Request, onDelta func(llm.DeltaEvent)) (llm.Message, error) {
	if m.source == nil {
		return m.base.Complete(ctx, original, onDelta)
	}
	for {
		config, changed, err := m.snapshot(ctx)
		if err != nil {
			return llm.Message{}, err
		}
		request := config.Provider.Request(original)
		request.URL, request.APIKey = config.Credential.LLMAPIBase, config.Credential.LLMAPIKey
		request.ProxyURL = config.Credential.LLMProxyURL
		request.Headers, request.ExtraBody = config.Credential.LLMHeaders, config.Credential.LLMExtraBody
		identity := llm.CallIdentityFromContext(ctx)
		options := messageOptions(config.Provider, request.URL)
		if projection, ok := ctx.Value(modelMessagesKey{}).(modelMessages); ok && identity.CallRole != "compaction" && projection.options != options {
			if err := projection.build(&request, config.Provider, request.URL); err != nil {
				return llm.Message{}, err
			}
		}
		if identity.CallRole == "compaction" {
			if original.MaxTokens != nil && (request.MaxTokens == nil || *original.MaxTokens < *request.MaxTokens) {
				request.MaxTokens = original.MaxTokens
			}
			request.ToolChoice = ""
			request.ExtraBody = make(map[string]any, len(config.Credential.LLMExtraBody))
			for key, value := range config.Credential.LLMExtraBody {
				if key != "tool_choice" && key != "messages" && key != "tools" {
					request.ExtraBody[key] = value
				}
			}
			if request.MaxTokens != nil {
				for _, key := range []string{"max_tokens", "max_completion_tokens", request.MaxTokensField} {
					if _, exists := request.ExtraBody[key]; exists {
						request.ExtraBody[key] = *request.MaxTokens
					}
					if _, exists := request.ThinkingParams[key]; exists {
						params := make(map[string]any, len(request.ThinkingParams))
						for name, value := range request.ThinkingParams {
							params[name] = value
						}
						params[key] = *request.MaxTokens
						request.ThinkingParams = params
					}
				}
			}
		}
		message, callErr, cause := func() (message llm.Message, callErr error, cause error) {
			callCtx, cancel := context.WithCancelCause(ctx)
			done := make(chan struct{})
			watchDone := make(chan struct{})
			go func() {
				defer close(watchDone)
				select {
				case <-changed:
					cancel(errModelChanged)
				case <-done:
				case <-callCtx.Done():
				}
			}()
			defer func() {
				close(done)
				<-watchDone
				cause = context.Cause(callCtx)
				cancel(nil)
			}()
			window := config.Provider.ContextWindow
			if window <= 0 {
				message, callErr = m.base.Complete(callCtx, request, onDelta)
				return
			}
			budgeted, budget := compaction.BudgetRequest(request, window)
			if allowed, _ := ctx.Value(persistentFitKey{}).(bool); allowed && identity.LoopName == "root" && identity.CallRole != "compaction" {
				if budget.FixedTokens >= budget.InputLimit {
					callErr = llm.RequestWindowTooSmall{Window: window, Personal: request.ModelAuthMode == llm.PersonalModelAuthMode}
					return
				}
				if budget.InputTokens > budget.InputLimit {
					callErr = errNeedsPersistentCompaction
					return
				}
			}
			projectionKey := modelProjectionKey{
				selection: config.Selection, loopName: identity.LoopName, callRole: identity.CallRole,
				options: options, window: window, outputTokens: budget.OutputTokens, explicitOutput: budget.ExplicitOutput,
			}
			sourceMessages := request.Messages
			if identity.CallRole != "compaction" {
				m.mu.Lock()
				cached, exists := m.projections[projectionKey]
				m.mu.Unlock()
				if exists && cached.count <= len(sourceMessages) {
					prefix, _ := json.Marshal(sourceMessages[:cached.count])
					if sha256.Sum256(prefix) == cached.digest {
						request.Messages = append(append([]any(nil), cached.messages...), sourceMessages[cached.count:]...)
						if request.MaxTokens == nil {
							request.MaxTokens = cached.maxTokens
						}
						budgeted, budget = compaction.BudgetRequest(request, window)
					}
				}
			}
			fitted, cropped, fitErr := compaction.FitBudgetedRequest(callCtx, budgeted, budget, window, m.base)
			callErr = fitErr
			if callErr == nil {
				message, callErr = m.base.Complete(callCtx, fitted, onDelta)
			}
			if callErr == nil && cropped && identity.CallRole != "compaction" {
				encoded, _ := json.Marshal(sourceMessages)
				m.mu.Lock()
				if m.projections == nil {
					m.projections = map[modelProjectionKey]modelProjection{}
				}
				m.projections[projectionKey] = modelProjection{count: len(sourceMessages), digest: sha256.Sum256(encoded), messages: fitted.Messages, maxTokens: fitted.MaxTokens}
				m.mu.Unlock()
			}
			return
		}()
		if ctx.Err() != nil {
			return message, ctx.Err()
		}
		select {
		case <-changed:
			cause = errModelChanged
		default:
		}
		if errors.Is(cause, errModelChanged) {
			if onDelta != nil {
				onDelta(llm.DeltaEvent{Reset: true})
			}
			continue
		}
		return message, callErr
	}
}

// Use the last resolved policy when building the next step. Complete still
// rechecks it before sending in case the user switched models in the meantime.
func currentMessageConfig(ctx context.Context, provider serverapi.Provider, apiBase string) (serverapi.Provider, string) {
	if live, ok := ctx.Value(liveModelKey{}).(*liveModel); ok && live.source != nil {
		live.mu.Lock()
		defer live.mu.Unlock()
		return live.config.Provider, live.config.Credential.LLMAPIBase
	}
	return provider, apiBase
}

func modelForContext(ctx context.Context, fallback Model) Model {
	if live, ok := ctx.Value(liveModelKey{}).(*liveModel); ok {
		return live
	}
	return fallback
}
