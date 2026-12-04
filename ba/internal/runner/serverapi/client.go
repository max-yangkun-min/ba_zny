package serverapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/blade-hq/blade-agent/ba/internal/sandboxcluster"
	"golang.org/x/sync/errgroup"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/observability"
	"github.com/blade-hq/blade-agent/ba/internal/runner/plan"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
)

type Client struct {
	baseURL    string
	gatewayURL string
	pluginURL  string
	key        []byte
	http       *http.Client
	pool       *workerPool
	limits     *sessionLimits
	prefixes   *prefixCache
}

type StatusError struct {
	Path string
	Code int
	Body string
}

func (e *StatusError) Error() string {
	return fmt.Sprintf("server %s: HTTP %d: %s", e.Path, e.Code, e.Body)
}

// UserDetail exposes the explicit business guidance in an internal API error.
func (e *StatusError) UserDetail() (code, message string) {
	var body struct {
		Detail struct {
			Code    string `json:"code"`
			Message string `json:"user_message"`
		} `json:"detail"`
	}
	if json.Unmarshal([]byte(e.Body), &body) == nil && body.Detail.Code != "" {
		return body.Detail.Code, strings.TrimSpace(body.Detail.Message)
	}
	return "", ""
}

func New(baseURL string, key []byte) (*Client, error) {
	if len(key) != 32 || baseURL == "" {
		return nil, errors.New("server URL and service key are required")
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	return &Client{baseURL: strings.TrimRight(baseURL, "/"), key: append([]byte(nil), key...), limits: &sessionLimits{}, prefixes: &prefixCache{},
		http: &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		}}}, nil
}

type registryTokenKey struct{}
type runCredential struct{ sessionID, token string }

// WithRegistryToken carries the run credential across child/platform calls.
// Context is memory-only; it cannot be serialized into RunSpec or run history.
func WithRegistryToken(ctx context.Context, sessionID, token string) context.Context {
	return context.WithValue(ctx, registryTokenKey{}, runCredential{sessionID, token})
}

type Lookup struct {
	SubagentRequestID     string `json:"-"`
	IncludeSubagentRoster bool   `json:"-"`
	// inherited from the owning run; never supplied by the model
	RootMemoryInGo  bool                         `json:"root_memory_in_go,omitempty"`
	Section         string                       `json:"section,omitempty"`
	EffectiveMode   string                       `json:"effective_mode,omitempty"`
	Resume          bool                         `json:"resume,omitempty"`
	Recovering      bool                         `json:"recovering,omitempty"`
	RegistryToken   string                       `json:"registry_token,omitempty"`
	EnvironmentKeys *[]string                    `json:"environment_keys,omitempty"`
	SessionID       string                       `json:"session_id"`
	UserID          string                       `json:"user_id"`
	Input           json.RawMessage              `json:"input,omitempty"`
	RuntimeEnv      map[string]string            `json:"runtime_env"`
	PrefixWorkspace string                       `json:"-"`
	PrefixConfig    *sessions.ConfigurationStamp `json:"prefix_config,omitempty"`
	CachedPrefixKey string                       `json:"cached_prefix_key,omitempty"`
}

func (c *Client) ValidateSession(ctx context.Context, lookup Lookup) error {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	gateway := *c
	gateway.baseURL = c.pluginURL
	var result struct {
		OK bool `json:"ok"`
	}
	return gateway.post(ctx, "/api/internal/runner/session-access", map[string]string{
		"session_id": lookup.SessionID, "user_id": lookup.UserID, "request_id": lookup.SubagentRequestID,
	}, &result)
}

// CanCompactIdle reads the gateway's durable queue, without a Python hop.
func (c *Client) CanCompactIdle(ctx context.Context, lookup Lookup, runID, consumedRequest string) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	gateway := *c
	gateway.baseURL = c.pluginURL
	var result struct {
		Idle bool `json:"idle"`
	}
	err := gateway.post(ctx, "/api/internal/runner/session-access", map[string]any{
		"session_id": lookup.SessionID, "user_id": lookup.UserID, "check_idle": true,
		"run_id": runID, "consumed_request": consumedRequest,
	}, &result)
	return result.Idle, err
}

type RunSpec struct {
	Subagent             bool                `json:"subagent,omitempty"`
	CompactionPreference string              `json:"compaction_preference,omitempty"`
	DisableTools         []string            `json:"disable_tools,omitempty"`
	SandboxServiceSpec   *SandboxServiceSpec `json:"sandbox_service_spec,omitempty"`
	// FileServiceSpec selects the lite runtime: files from the file service,
	// no container, no command execution. Exactly one of it and
	// SandboxServiceSpec is set; both absent is a programming error, not a
	// default, because silently picking one would run the session in the wrong
	// environment.
	FileServiceSpec        *FileServiceSpec  `json:"file_service_spec,omitempty"`
	FileCheckpointsEnabled bool              `json:"file_checkpoints_enabled"`
	ClientRequestID        string            `json:"client_request_id"`
	StartReason            string            `json:"start_reason"`
	InputKind              string            `json:"input_kind,omitempty"`
	ReceivedAt             string            `json:"received_at,omitempty"`
	TimeZone               string            `json:"time_zone,omitempty"`
	SessionID              string            `json:"session_id"`
	UserID                 string            `json:"user_id"`
	Message                json.RawMessage   `json:"message"`
	Model                  string            `json:"model"`
	Provider               Provider          `json:"provider"`
	SystemPrompt           string            `json:"system_prompt"`
	Tools                  []json.RawMessage `json:"tools"`
	ToolNames              map[string]string `json:"tool_names"`
	ToolIntentOnly         map[string]bool   `json:"tool_intent_only,omitempty"`

	CWD         string `json:"cwd"`
	RuntimeHome string `json:"runtime_home"`

	Mode             string `json:"mode"`
	WorkspaceRoot    string `json:"workspace_root"`
	ArtifactsDir     string `json:"artifacts_dir"`
	ArtifactsDisplay string `json:"artifacts_display"`

	MaxTurns              int             `json:"max_turns"`
	BranchTip             string          `json:"branch_tip"`
	Headless              bool            `json:"headless"`
	OutputSchema          json.RawMessage `json:"output_schema"`
	SubmitResultValidator json.RawMessage `json:"submit_result_validator"`
	CompactionRatio       float64         `json:"compaction_ratio"`
	BgHostRoot            string          `json:"bg_host_root"`
	BgContainerRoot       string          `json:"bg_container_root"`
	BgWrapperPath         string          `json:"bg_wrapper_path"`
	ContextSources        json.RawMessage `json:"context_sources,omitempty"`
	ContextAttachments    json.RawMessage `json:"context_attachments,omitempty"`
	Refs                  json.RawMessage `json:"refs,omitempty"`
	PluginContext         json.RawMessage `json:"plugin_context,omitempty"`
	TopicAssetRefs        json.RawMessage `json:"topic_asset_refs,omitempty"`
	TopicAssetNote        json.RawMessage `json:"topic_asset_note,omitempty"`
	Raw                   json.RawMessage `json:"-"`
	ModelTools            []any           `json:"-"`
	ModelToolTokens       int             `json:"-"`
}

// SandboxServiceSpec contains only the identity needed to resolve the user's
// persistent sandbox. Normal runs receive node credentials in PreparedSandbox
// from BA instead of requiring cluster-wide secrets in the runner environment.
type SandboxServiceSpec struct {
	UserID          string `json:"user_id"`
	ImageTag        string `json:"image_tag,omitempty"`
	SandboxType     string `json:"sandbox_type,omitempty"`
	TemporaryTaskID string `json:"temporary_task_id,omitempty"`
}

// FileServiceSpec names the file service backing a lite session. It carries the
// user whose root the files belong to and the logical root the tools work in;
// the service address and credential come from the runner's own environment so
// an address never travels through a session record.
type FileServiceSpec struct {
	UserID string `json:"user_id"`
	// Root is the logical root handed to the file service, normally "/".
	Root string `json:"root,omitempty"`
}

type ChildSpec struct {
	DisableTools    []string          `json:"disable_tools,omitempty"`
	SystemPrompt    string            `json:"system_prompt"`
	Tools           []json.RawMessage `json:"tools"`
	ToolNames       map[string]string `json:"tool_names"`
	ToolIntentOnly  map[string]bool   `json:"tool_intent_only,omitempty"`
	ContextLoopName string            `json:"context_loop_name"`
	ContextAtoms    []Atom            `json:"context_atoms"`
}

// FlowStep is one step of a skill's fixed flow (flows/<name>.yaml) as
// validated and expanded by the Python prepare route: command text already
// has its {{id}} references turned into ${BLADE_STEP_id} for Shell, Refs
// names the variables to fill.
type FlowStep struct {
	ID          string       `json:"id"`
	Type        string       `json:"type"`
	Description string       `json:"description"`
	Prompt      string       `json:"prompt"`
	Skill       string       `json:"skill"`
	Command     string       `json:"command"`
	Shell       string       `json:"shell"`
	Refs        []string     `json:"refs"`
	Branches    [][]FlowStep `json:"branches"`
	Then        []FlowStep   `json:"then"`
	Else        []FlowStep   `json:"else"`
	ElseStop    bool         `json:"else_stop"`
	ElseOutput  string       `json:"else_output"`
	Output      string       `json:"output"`
}

// FlowPlan is everything one fixed-flow run needs; Python owns validation.
type FlowPlan struct {
	Label  string            `json:"label"`
	Steps  []FlowStep        `json:"steps"`
	Ctx    map[string]string `json:"ctx"`
	Note   string            `json:"note"`
	Env    map[string]string `json:"env"`
	Result string            `json:"result"`
}

type Provider struct {
	ModelAuthMode                   string                  `json:"model_auth_mode"`
	VisionOverrideEpoch             string                  `json:"vision_override_epoch"`
	Model                           string                  `json:"model"`
	ContextWindow                   int                     `json:"context_window"`
	EnableThinking                  bool                    `json:"enable_thinking"`
	ThinkingParams                  map[string]any          `json:"thinking_params"`
	ReasoningFallbacks              []llm.ReasoningFallback `json:"reasoning_fallbacks"`
	RequiresReasoningReplay         bool                    `json:"requires_reasoning_replay"`
	ReplayReasoningDetails          bool                    `json:"replay_reasoning_details"`
	RequestTimeoutSeconds           float64                 `json:"request_timeout_seconds"`
	VerifyTLS                       *bool                   `json:"verify_tls"`
	ReplayAssistantReasoningContent bool                    `json:"replay_assistant_reasoning_content"`
	SupportsVision                  bool                    `json:"supports_vision"`
	SupportsStreamUsage             bool                    `json:"supports_stream_usage"`
	ToolResultImageMode             string                  `json:"tool_result_image_mode"`
	MaxTokens                       *int                    `json:"max_tokens"`
	MaxTokensField                  string                  `json:"max_tokens_field"`
	ToolChoice                      string                  `json:"tool_choice"`
	Temperature                     *float64                `json:"temperature"`
	TopP                            *float64                `json:"top_p"`
}

type Credential struct {
	LLMAPIKey    string            `json:"llm_api_key"`
	LLMAPIBase   string            `json:"llm_api_base"`
	LLMProxyURL  string            `json:"llm_proxy_url"`
	LLMHeaders   map[string]string `json:"llm_headers"`
	LLMExtraBody map[string]any    `json:"llm_extra_body"`

	BladeAPIToken string `json:"blade_api_token"`
}

// Atom is a rendered Context contribution. The server owns its domain fetcher;
// the runner owns the history-based publish/retain/remove decision.
type Atom struct {
	MemoryHitIDs         []int64       `json:"memory_hit_ids,omitempty"`
	Name                 string        `json:"name"`
	Order                int           `json:"order"`
	Status               string        `json:"status"`
	Value                *ContextValue `json:"value"`
	RetainedValue        *ContextValue `json:"retained_value"`
	UnavailableRetention string        `json:"unavailable_retention,omitempty"`
	ErrorCode            string        `json:"error_code"`
	UpdateFormat         string        `json:"update_format"`
	InjectionPolicy      string        `json:"injection_policy"`
}

type ContextValue struct {
	Content any            `json:"content"`
	Source  map[string]any `json:"source"`
	Display map[string]any `json:"display"`
}

func (c *Client) call(ctx context.Context, path string, input, output any) error {
	callCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	return c.post(callCtx, "/internal/runner/"+path, input, output)
}

func (c *Client) TouchSession(ctx context.Context, sessionID string) error {
	gateway := *c
	gateway.baseURL = c.pluginURL
	var response struct{ OK bool }
	return gateway.post(ctx, "/api/internal/runner/maintenance/consume-session",
		map[string]any{"session_id": sessionID, "touch_only": true}, &response)
}

func (c *Client) post(ctx context.Context, path string, input, output any) error {
	started := time.Now()
	status := "error"
	defer func() { observability.ServerQuery(path, status, time.Since(started)) }()
	body, err := json.Marshal(input)
	if err != nil {
		return err
	}
	credential, scoped := ctx.Value(registryTokenKey{}).(runCredential)
	token := credential.token
	if scoped && strings.HasPrefix(path, "/internal/runner/") {
		var fields map[string]json.RawMessage
		if err := json.Unmarshal(body, &fields); err != nil {
			return err
		}
		var sessionID string
		if err := json.Unmarshal(fields["session_id"], &sessionID); err != nil || sessionID != credential.sessionID {
			return errors.New("mismatched run credential scope")
		}
		fields["registry_token"], _ = json.Marshal(token)
		body, err = json.Marshal(fields)
		if err != nil {
			return err
		}
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.requestBase()+path, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", serviceauth.Bearer(c.key))
	response, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		errorLimit := int64(4096)
		if strings.HasPrefix(path, "/api/internal/runner/plugins/") {
			errorLimit = 8 << 20
		}
		text, _ := io.ReadAll(io.LimitReader(response.Body, errorLimit))
		return &StatusError{Path: path, Code: response.StatusCode, Body: redactCredential(strings.TrimSpace(string(text)), token)}
	}
	limit := int64(8 << 20)
	if path == "/internal/runner/prepare" {
		limit *= 7
	}
	if err := json.NewDecoder(io.LimitReader(response.Body, limit)).Decode(output); err != nil {
		return err
	}
	status = "ok"
	return nil
}

func (c *Client) postBinary(ctx context.Context, path string, content io.Reader, size int64, headers map[string]string, output any) error {
	started := time.Now()
	status := "error"
	defer func() { observability.ServerQuery(path, status, time.Since(started)) }()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.requestBase()+path, content)
	if err != nil {
		return err
	}
	req.ContentLength = size
	if size == 0 {
		req.Body = http.NoBody
	}
	req.Header.Set("Content-Type", "application/pdf")
	req.Header.Set("Authorization", serviceauth.Bearer(c.key))
	for key, value := range headers {
		req.Header.Set(key, value)
	}
	response, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(response.Body, 4096))
		return &StatusError{Path: path, Code: response.StatusCode, Body: redactCredential(strings.TrimSpace(string(body)), registryToken(ctx))}
	}
	if err := json.NewDecoder(io.LimitReader(response.Body, 8<<20)).Decode(output); err != nil {
		return err
	}
	status = "ok"
	return nil
}

type PreparedRun struct {
	HistoryVersion string            `json:"history_version,omitempty"`
	Spec           RunSpec           `json:"spec"`
	Credential     Credential        `json:"credential"`
	Env            map[string]string `json:"env"`
	Configs        []json.RawMessage `json:"configs"`
	Atoms          []Atom            `json:"atoms"`
}

// PrepareSandbox keeps skill and CLI publication with the Python resource owner.
// It runs only on the first actual sandbox operation, never during run admission.
func (c *Client) PublishSandboxAssets(ctx context.Context, lookup Lookup, route sandboxcluster.Route) error {
	var result struct {
		OK bool `json:"ok"`
	}
	request := struct {
		Lookup
		ExpectedGRPCEndpoint string `json:"expected_grpc_endpoint"`
		ExpectedNodeID       string `json:"expected_node_id"`
		ExpectedGeneration   int64  `json:"expected_generation"`
	}{lookup, route.GRPCEndpoint, route.NodeID, route.Generation}
	return c.post(ctx, "/internal/runner/publish-sandbox-assets", request, &result)
}

// PreparedSandbox is an in-memory transport binding, never part of persisted RunSpec.
type PreparedSandbox struct {
	ContainerID string               `json:"container_id"`
	Spec        SandboxServiceSpec   `json:"sandbox_service_spec"`
	Route       sandboxcluster.Route `json:"route"`
}

func (c *Client) PrepareSandbox(ctx context.Context, lookup Lookup) (PreparedSandbox, error) {
	var value PreparedSandbox
	prepareCtx, cancel := context.WithTimeout(ctx, 120*time.Second)
	defer cancel()
	err := c.post(prepareCtx, "/internal/runner/prepare-sandbox", lookup, &value)
	return value, err
}

func (c *Client) PrepareRun(ctx context.Context, lookup Lookup) (PreparedRun, error) {
	started := time.Now()
	value, err := c.prepareRun(ctx, lookup)
	// The HTTP metric in post excludes local spec and Context completion.
	observability.ServerQuery("prepare_run_total", prepareRunStatus(err), time.Since(started))
	return value, err
}

func prepareRunStatus(err error) string {
	var status *StatusError
	switch {
	case err == nil:
		return "ok"
	case errors.Is(err, context.Canceled):
		return "canceled"
	case errors.Is(err, context.DeadlineExceeded):
		return "deadline"
	case errors.As(err, &status):
		switch status.Code {
		case http.StatusConflict:
			return "http_409"
		case http.StatusServiceUnavailable:
			return "http_503"
		case http.StatusGatewayTimeout:
			return "http_504"
		}
	}
	return "error"
}

func (c *Client) prepareRun(ctx context.Context, lookup Lookup) (PreparedRun, error) {
	var value PreparedRun
	originalLookup := lookup
	identity := prefixIdentity{lookup.UserID, lookup.SessionID}
	var cached *preparedPrefix
	var mcp sessions.MCPPrefixFiles
	if lookup.PrefixConfig != nil && c.pluginURL != "" {
		var available bool
		mcp, available = sessions.ReadMCPPrefixFiles(lookup.PrefixWorkspace, lookup.SessionID)
		if !available {
			lookup.PrefixConfig = nil
		}
	}
	if lookup.PrefixConfig != nil {
		if candidate := c.prefixes.get(identity); candidate != nil && candidate.config == *lookup.PrefixConfig && candidate.mcp == mcp {
			cached = candidate
			lookup.CachedPrefixKey = cached.etag
		}
	}
	var response struct {
		MemoryRecallInput        *memoryRecallInput        `json:"memory_recall_input"`
		SkillRecommendationInput *SkillRecommendationInput `json:"skill_recommendation_input"`
		HistoryVersion           string                    `json:"history_version"`
		Spec                     json.RawMessage           `json:"spec"`
		Credential               Credential                `json:"credential"`
		Env                      map[string]string         `json:"env"`
		Atoms                    []Atom                    `json:"atoms"`
		ContextsFrozen           bool                      `json:"contexts_frozen"`
		Capabilities             *CapabilitySnapshot       `json:"capabilities"`
		PrefixKey                string                    `json:"prefix_key"`
		PrefixReused             bool                      `json:"prefix_reused"`
	}
	prepareCtx, cancel := context.WithTimeout(ctx, 120*time.Second)
	defer cancel()
	lookup.RootMemoryInGo = c.gatewayURL != ""
	err := c.post(prepareCtx, "/internal/runner/prepare", lookup, &response)
	if err != nil {
		return value, err
	}
	var reused *preparedPrefix
	if response.PrefixReused {
		if cached == nil || cached.etag != response.PrefixKey {
			return value, errors.New("runner prepare returned an unknown prefix")
		}
		reused = cached
	}
	var cacheable bool
	if lookup.Section == "context" {
		err = json.Unmarshal(response.Spec, &value.Spec)
	} else {
		value.Spec, cacheable, err = c.decodeRunSpec(ctx, lookup, response.Spec, reused)
		lookup.IncludeSubagentRoster = value.Spec.Mode != "planning" && value.Spec.ToolNames["spawn_agent"] == "builtin:spawn_agent"
	}
	value.HistoryVersion = response.HistoryVersion
	value.Credential, value.Env = response.Credential, response.Env
	if err == nil {
		var input map[string]json.RawMessage
		if len(lookup.Input) > 0 {
			err = json.Unmarshal(lookup.Input, &input)
		}
		if input == nil {
			input = map[string]json.RawMessage{}
		}
		for name, field := range map[string]json.RawMessage{"context_attachments": value.Spec.ContextAttachments, "refs": value.Spec.Refs, "plugin_context": value.Spec.PluginContext, "topic_asset_refs": value.Spec.TopicAssetRefs, "topic_asset_note": value.Spec.TopicAssetNote} {
			if !lookup.Resume && len(field) > 0 {
				input[name] = field
			}
		}
		if err == nil {
			lookup.Input, err = json.Marshal(input)
		}
		if err == nil && value.Spec.StartReason != "manual-compaction" {
			value.Atoms, err = c.completeAtoms(ctx, lookup, response.Atoms, response.ContextsFrozen, value.Spec.DisableTools, response.Capabilities, response.SkillRecommendationInput, response.MemoryRecallInput)
		}
	}
	if err == nil && lookup.PrefixConfig != nil && response.PrefixKey != "" {
		if c.pluginURL != "" {
			current, available := sessions.ReadMCPPrefixFiles(lookup.PrefixWorkspace, lookup.SessionID)
			if !available || current != mcp {
				if reused != nil {
					originalLookup.PrefixConfig, originalLookup.CachedPrefixKey = nil, ""
					return c.prepareRun(ctx, originalLookup)
				}
				return value, nil
			}
		}
		spec := value.Spec
		if reused == nil && cacheable && spec.UserID == lookup.UserID && spec.SessionID == lookup.SessionID {
			c.prefixes.put(&preparedPrefix{
				identity: identity, etag: response.PrefixKey, config: *lookup.PrefixConfig, mcp: mcp,
				prompt: spec.SystemPrompt, tools: spec.Tools, names: spec.ToolNames, intentOnly: spec.ToolIntentOnly,
				disabled: spec.DisableTools, modelTools: spec.ModelTools, modelToolTokens: spec.ModelToolTokens,
			})
		}
	}
	return value, err
}

func (c *Client) prepareSection(ctx context.Context, section string, input, output any) error {
	raw, err := json.Marshal(input)
	if err != nil {
		return err
	}
	var fields map[string]json.RawMessage
	if err = json.Unmarshal(raw, &fields); err != nil {
		return err
	}
	fields["section"], _ = json.Marshal(section)
	return c.call(ctx, "prepare", fields, output)
}

func (c *Client) decodeRunSpec(ctx context.Context, lookup Lookup, raw json.RawMessage, cached *preparedPrefix) (RunSpec, bool, error) {
	var spec RunSpec
	if err := json.Unmarshal(raw, &spec); err != nil {
		return spec, false, err
	}
	cacheable := true
	if cached != nil {
		cached.apply(&spec)
	} else {
		if c.pluginURL != "" {
			toolMode := spec.Mode
			if toolMode == "planning" {
				toolMode = "executing"
			}
			err := c.installSessionTools(ctx, lookup, toolMode, &spec.Tools, &spec.ToolNames)
			if err != nil {
				if spec.Mode != "planning" {
					return spec, false, err
				}
				cacheable = false
			}
			installLazyDefinitions(toolMode, &spec.Tools, &spec.ToolNames)
			filterDisabledTools(spec.DisableTools, &spec.Tools, spec.ToolNames)
		}
		var err error
		spec.ToolIntentOnly, err = installToolDescriptions(spec.Tools, spec.ToolNames, spec.ToolIntentOnly)
		if err != nil {
			return spec, false, err
		}
		spec.Tools, spec.ToolNames = plan.InstallTools(spec.Tools, spec.ToolNames, spec.DisableTools)
		spec.ModelTools, spec.ModelToolTokens = llm.PrepareTools(spec.Tools)
	}

	var frozen map[string]json.RawMessage
	if err := json.Unmarshal(raw, &frozen); err != nil {
		return spec, false, err
	}
	if c.pluginURL != "" {
		if spec.StartReason == "user" && !lookup.Resume && len(spec.Message) > 0 && string(spec.Message) != "null" {
			spec.PluginContext = c.resolveEntities(ctx, lookup, spec.Refs)
		}
		frozen["plugin_context"] = spec.PluginContext
	}
	// Persist the exact prepared definitions before adopting a new run.
	frozen["system_prompt"], _ = json.Marshal(spec.SystemPrompt)
	frozen["tools"], _ = json.Marshal(spec.Tools)
	frozen["tool_names"], _ = json.Marshal(spec.ToolNames)
	frozen["tool_intent_only"], _ = json.Marshal(spec.ToolIntentOnly)
	frozen["disable_tools"], _ = json.Marshal(spec.DisableTools)
	for _, field := range []string{"plan_progress_provider", "tool_specs", "bg_host_root", "bg_container_root",
		"registry_token", "runtime_env", "sandbox_spec", "sandbox_service_spec", "sandbox_address", "container_id"} {
		delete(frozen, field)
	}
	var err error
	spec.Raw, err = json.Marshal(frozen)
	return spec, cacheable, err
}

func optionalString(value string) any {
	if value == "" {
		return nil
	}
	return value
}

func (c *Client) GetChildSpec(ctx context.Context, lookup Lookup, loopName, prompt, skillID string) (ChildSpec, error) {
	ctx = withCapabilitySnapshot(ctx, nil)
	var spec ChildSpec
	err := c.call(ctx, "child-spec", map[string]any{"session_id": lookup.SessionID,
		"user_id": lookup.UserID, "input": lookup.Input, "loop_name": loopName, "prompt": prompt, "skill_id": skillID, "effective_mode": optionalString(lookup.EffectiveMode)}, &spec)
	if err == nil && c.pluginURL != "" {
		if err = c.installSessionTools(ctx, lookup, lookup.EffectiveMode, &spec.Tools, &spec.ToolNames); err != nil {
			return spec, err
		}
		installLazyDefinitions(lookup.EffectiveMode, &spec.Tools, &spec.ToolNames)
		filterDisabledTools(spec.DisableTools, &spec.Tools, spec.ToolNames)
		connector, connectorErr := c.connectorAtom(ctx, lookup, spec.DisableTools...)
		if connectorErr != nil {
			return spec, connectorErr
		}
		spec.ContextAtoms = append(spec.ContextAtoms, entityAtom(lookup.Input), connector)
		atom, atomErr := c.lazyAtom(ctx, lookup, spec.DisableTools)
		if atomErr != nil {
			return spec, atomErr
		}
		spec.ContextAtoms = append(spec.ContextAtoms, atom, c.capabilityAtom(ctx, lookup, spec.DisableTools...))
	}
	if err == nil {
		spec.Tools, spec.ToolNames = plan.FilterTools(lookup.EffectiveMode, spec.Tools, spec.ToolNames)
		spec.ToolIntentOnly, err = installToolDescriptions(spec.Tools, spec.ToolNames, spec.ToolIntentOnly)
	}
	return spec, err
}

func (c *Client) PrepareFlow(ctx context.Context, lookup Lookup, skillID, flow string, inputs map[string]any) (FlowPlan, error) {
	var plan FlowPlan
	callCtx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	err := c.post(callCtx, "/internal/runner/workflow-prepare", map[string]any{
		"session_id": lookup.SessionID, "user_id": lookup.UserID, "skill_id": skillID, "flow": flow, "inputs": inputs,
	}, &plan)
	return plan, err
}

func (c *Client) completeAtoms(ctx context.Context, lookup Lookup, atoms []Atom, frozen bool, disabled []string, capabilities *CapabilitySnapshot, recommendations *SkillRecommendationInput, memory *memoryRecallInput) ([]Atom, error) {
	defer observeAtomStage("complete_atoms")()
	ctx = withCapabilitySnapshot(ctx, capabilities)
	group, fetchCtx := errgroup.WithContext(ctx)
	var lazy, capability, connector, roster, recommended, recalled Atom
	if !frozen && memory != nil {
		for _, atom := range atoms {
			if atom.Name == "memory" {
				group.Go(func() error {
					recalled = c.recallMemory(fetchCtx, lookup.UserID, *memory, atom)
					return nil
				})
				break
			}
		}
	}
	if c.pluginURL != "" {
		group.Go(func() error {
			defer observeAtomStage("complete_atoms_recommendations")()
			var err error
			recommended, err = c.skillRecommendations(fetchCtx, lookup, recommendations)
			return err
		})
		group.Go(func() error {
			defer observeAtomStage("complete_atoms_lazy")()
			var err error
			lazy, err = c.lazyAtom(fetchCtx, lookup, disabled)
			return err
		})
		group.Go(func() error {
			defer observeAtomStage("complete_atoms_capabilities")()
			capability = c.capabilityAtom(fetchCtx, lookup, disabled...)
			return nil
		})
		if !frozen {
			group.Go(func() error {
				defer observeAtomStage("complete_atoms_connectors")()
				var err error
				connector, err = c.connectorAtom(fetchCtx, lookup, disabled...)
				return err
			})
		}
		if lookup.IncludeSubagentRoster {
			group.Go(func() error {
				defer observeAtomStage("complete_atoms_roster")()
				var err error
				roster, err = c.SubagentRoster(fetchCtx, lookup)
				return err
			})
		} else {
			observeReplacement("subagents:roster", "not_applicable")
			if !frozen {
				roster = SubagentRosterAtom("")
			}
		}
	}
	if err := group.Wait(); err != nil {
		return nil, err
	}
	if recalled.Name != "" {
		for i := range atoms {
			if atoms[i].Name == recalled.Name {
				atoms[i] = recalled
				break
			}
		}
	}
	if c.pluginURL != "" {
		atoms = append(atoms, lazy, capability)
		if recommended.Name != "" {
			atoms = append(atoms, recommended)
		}
		if !frozen {
			atoms = append(atoms, connector)
		}
		if roster.Name != "" {
			atoms = slices.DeleteFunc(atoms, func(atom Atom) bool { return atom.Name == roster.Name })
			atoms = append(atoms, roster)
		}
	}
	current := append(textAttachmentAtoms(lookup.Input), entityAtom(lookup.Input), attachmentAtom(lookup.Input))
	// Continuations include application contributions reconstructed from history.
	// The current input replaces matching frozen values before projection; sending
	// both would publish the new value and then restore the stale one.
	names := make(map[string]bool, len(current))
	for _, atom := range current {
		names[atom.Name] = true
	}
	atoms = slices.DeleteFunc(atoms, func(atom Atom) bool { return names[atom.Name] })
	return append(atoms, current...), nil
}

func (c *Client) CommitWorkspaceChange(ctx context.Context, lookup Lookup, recordID string) error {
	var value struct {
		OK bool `json:"ok"`
	}
	if err := c.call(ctx, "commit-workspace-change", map[string]any{
		"session_id": lookup.SessionID, "user_id": lookup.UserID, "record_id": recordID,
	}, &value); err != nil {
		return err
	}
	if !value.OK {
		return errors.New("workspace change was not confirmed")
	}
	return nil
}

func (c *Client) GetCredential(ctx context.Context, lookup Lookup) (Credential, error) {
	var value Credential
	var response struct {
		Credential Credential `json:"credential"`
	}
	err := c.prepareSection(ctx, "credential", lookup, &response)
	value = response.Credential
	return value, err
}

func (c *Client) ResolveToolEnv(ctx context.Context, lookup Lookup) (map[string]string, error) {
	var value struct {
		Env map[string]string `json:"env"`
	}
	err := c.prepareSection(ctx, "env", lookup, &value)
	return value.Env, err
}

type PlatformToolResult struct {
	Result struct {
		Output       string            `json:"output"`
		IsError      bool              `json:"is_error"`
		Metadata     json.RawMessage   `json:"metadata"`
		ExtraContent []json.RawMessage `json:"extra_content"`
		Pause        json.RawMessage   `json:"pause"`
	} `json:"result"`
	AppendRecords []json.RawMessage `json:"append_records"`
}

func (c *Client) CallPlatformTool(ctx context.Context, lookup Lookup, loopName, name, callID string, arguments map[string]any) (PlatformToolResult, error) {
	callCtx, cancel := context.WithTimeout(ctx, 120*time.Second)
	defer cancel()
	var value PlatformToolResult
	err := c.post(callCtx, "/internal/runner/platform-tool", map[string]any{
		"session_id": lookup.SessionID, "user_id": lookup.UserID, "loop_name": loopName,
		"name": name, "tool_call_id": callID, "arguments": arguments, "effective_mode": optionalString(lookup.EffectiveMode),
	}, &value)
	return value, err
}

type RichFileResult struct {
	Content      string            `json:"content"`
	Metadata     json.RawMessage   `json:"metadata"`
	ExtraContent []json.RawMessage `json:"extra_content"`
	TotalPages   int               `json:"total_pages"`
	PreviewPages int               `json:"preview_pages"`
}

func (c *Client) ConvertRichFile(ctx context.Context, lookup Lookup, content io.Reader, size int64, checksum, pages string, imagePreview bool) (RichFileResult, error) {
	callCtx, cancel := context.WithTimeout(ctx, 120*time.Second)
	defer cancel()
	var value RichFileResult
	preview := "false"
	if imagePreview {
		preview = "true"
	}
	err := c.postBinary(callCtx, "/internal/runner/convert-rich-file", content, size, map[string]string{
		"X-Runner-Session-ID": lookup.SessionID, "X-Runner-User-ID": lookup.UserID,
		"X-Runner-Pages": pages, "X-Runner-Image-Preview": preview,
		"X-Runner-Content-SHA256": checksum,
	}, &value)
	return value, err
}

func (c *Client) ValidateSubmitResult(ctx context.Context, lookup Lookup, arguments map[string]any, schema json.RawMessage) (string, error) {
	var result struct {
		Error string `json:"error"`
	}
	err := c.call(ctx, "validate-submit-result", map[string]any{
		"session_id": lookup.SessionID, "user_id": lookup.UserID,
		"arguments": arguments, "output_schema": schema,
	}, &result)
	return result.Error, err
}

func registryToken(ctx context.Context) string {
	credential, _ := ctx.Value(registryTokenKey{}).(runCredential)
	return credential.token
}
func redactCredential(value, token string) string {
	if token != "" {
		return strings.ReplaceAll(value, token, "[redacted]")
	}
	return value
}

// SnapshotSkillFiles preserves the server-owned skill-editor snapshot service.
// It is best effort at the caller; a failed HTTP connection is never retried.
func (c *Client) SnapshotSkillFiles(ctx context.Context, lookup Lookup, key *string) error {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	var result struct{}
	return c.SessionMaintenance(ctx, map[string]any{"operation": "snapshot", "session_id": lookup.SessionID, "user_id": lookup.UserID, "key": key}, &result)
}

// ModelsConfig asks Python for the rendered model configuration payload. Go
// caches the result; Python stays the only place that builds it.
func (c *Client) ModelsConfig(ctx context.Context, scope ModelsScope) (json.RawMessage, error) {
	var output struct {
		Payload json.RawMessage `json:"payload"`
	}
	if err := c.post(ctx, "/internal/runner/models-config", scope, &output); err != nil {
		return nil, err
	}
	return output.Payload, nil
}

// ModelsScope carries the caller identity Python trims the payload for.
type ModelsScope struct {
	UserID string            `json:"user_id,omitempty"`
	Token  string            `json:"token,omitempty"`
	Header map[string]string `json:"header,omitempty"`
}

// AdminModelConfig forwards one administrator model configuration request.
// Python owns the configuration model and the dialect-derived effective values,
// so Go relays the request instead of re-deriving them. The upstream status is
// returned as-is: probe creation answers 202, and collapsing that to 200 (or an
// error) would break the caller.
func (c *Client) AdminModelConfig(ctx context.Context, method, path string, body []byte, headers map[string]string) (int, []byte, error) {
	return c.relay(ctx, method, "/internal/runner/admin-model-config/api/admin/model-config"+path, body, headers, true)
}

// relay performs one service-authenticated request and returns the raw body.
// relay performs one service-authenticated request. affinity pins the request to a
// single worker for endpoints whose state lives in that process.
func (c *Client) relay(ctx context.Context, method, path string, body []byte, headers map[string]string, affinity bool) (int, []byte, error) {
	base := c.requestBase()
	if affinity && c.pool != nil {
		base = c.pool.affinity().String()
	}
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, base+path, reader)
	if err != nil {
		return 0, nil, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Authorization", serviceauth.Bearer(c.key))
	for key, value := range headers {
		req.Header.Set(key, value)
	}
	response, err := c.http.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer response.Body.Close()
	payload, err := io.ReadAll(io.LimitReader(response.Body, 8<<20))
	if err != nil {
		return 0, nil, err
	}
	// Any 2xx is a success the caller may need to observe verbatim (202 for a
	// started probe run). Failures keep their status so the handler can decide
	// whether to relay or collapse them.
	return response.StatusCode, payload, nil
}

// IsSandboxCapacityError recognizes only the explicit preparation contract.
// HTTP 503 alone (or arbitrary upstream text) cannot identify a capacity issue.
func IsSandboxCapacityError(err error) bool {
	return hasPrepareErrorCode(err, http.StatusServiceUnavailable, "sandbox_capacity_unavailable")
}

func IsHistoryChangedError(err error) bool {
	return hasPrepareErrorCode(err, http.StatusConflict, "history_changed_during_preparation")
}

func hasPrepareErrorCode(err error, statusCode int, detailCode string) bool {
	var status *StatusError
	if !errors.As(err, &status) || status == nil || status.Code != statusCode || status.Path != "/internal/runner/prepare" {
		return false
	}
	var body struct {
		Detail struct {
			Code string `json:"code"`
		} `json:"detail"`
	}
	return json.Unmarshal([]byte(status.Body), &body) == nil && body.Detail.Code == detailCode
}

func (c *Client) PrepareHooks(ctx context.Context, lookup Lookup) ([]json.RawMessage, error) {
	if c == nil || c.pluginURL == "" {
		return nil, nil
	}
	gateway := *c
	gateway.baseURL = c.pluginURL
	var value struct {
		Configs []json.RawMessage `json:"configs"`
	}
	err := gateway.post(ctx, "/api/internal/runner/hooks", map[string]string{
		"session_id":     lookup.SessionID,
		"user_id":        lookup.UserID,
		"registry_token": lookup.RegistryToken,
	}, &value)
	return value.Configs, err
}

// DeliverDaemonCapture sends a daemon event to the Python session computer
// permission check and Socket.IO room publisher.
func (c *Client) DeliverDaemonCapture(ctx context.Context, daemonID, userID string, event json.RawMessage) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	var result struct{}
	return c.post(ctx, "/internal/daemon-capture", map[string]any{
		"daemon_id": daemonID, "user_id": userID, "event": event,
	}, &result)
}

// PrepareSessionSolution materializes the package, skills and setup for a
// reserved session directory. Go remains responsible for publishing the row.
func (c *Client) PrepareSessionSolution(ctx context.Context, input, output any) error {
	return c.post(ctx, "/internal/runner/session-creation/solution", input, output)
}

func (c *Client) InitializeSessionSolution(ctx context.Context, input any) error {
	var result struct{ OK bool }
	return c.post(ctx, "/internal/runner/session-creation/init", input, &result)
}

func (c *Client) DiscoverEagerSessionMCP(ctx context.Context, input any) (json.RawMessage, error) {
	var catalog json.RawMessage
	err := c.post(ctx, "/internal/runner/session-creation/eager-mcp", input, &catalog)
	return catalog, err
}

func (c *Client) ActivateSessionResources(ctx context.Context, input any) error {
	var result struct{ OK bool }
	return c.post(ctx, "/internal/runner/session-creation/activation", input, &result)
}

func (c *Client) CheckAnonymousSessionModel(ctx context.Context, input any) error {
	var result struct{ OK bool }
	return c.post(ctx, "/internal/runner/session-creation/anonymous-model", input, &result)
}

func (c *Client) TeardownAnonymousSessionSandbox(ctx context.Context, input any) error {
	var result struct{ OK bool }
	return c.post(ctx, "/internal/runner/session-creation/anonymous-sandbox-teardown", input, &result)
}
