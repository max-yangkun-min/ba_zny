package server

import (
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"regexp"
	"strings"
	"unicode/utf8"
)

// The nullable values match the fields emitted by the SDK's create payload.
type createSessionRequest struct {
	Intent    string `json:"intent"`
	Initiator string `json:"initiator"`
	createSessionSolutionRequest
	Model                *string            `json:"model"`
	EnableThinking       *bool              `json:"enable_thinking"`
	MemoryEnabled        *bool              `json:"memory_enabled"`
	Env                  map[string]*string `json:"env"`
	DisableTools         []string           `json:"disable_tools"`
	MCPSources           []createMCPSource  `json:"mcp_sources"`
	SkipConfirmations    bool               `json:"skip_confirmations"`
	CompactionRatio      *float64           `json:"compaction_ratio"`
	CompactionPreference string             `json:"compaction_preference"`
	ParentSessionID      *string            `json:"parent_session_id"`
	EnabledPlugins       []string           `json:"enabled_plugin_ids"`
	DisabledPlugins      []string           `json:"disabled_plugin_ids"`
	ExcludedComputers    []string           `json:"excluded_computers"`
	RuntimeKind          string             `json:"runtime_kind"`

	// Published beta4 clients still send these retired fields.
	TemplateID     string  `json:"template_id,omitempty"`
	RuntimeType    *string `json:"runtime_type,omitempty"`
	DaemonID       string  `json:"daemon_id,omitempty"`
	AgentRuntimeID string  `json:"agent_runtime_id,omitempty"`
	PrimarySkillID string  `json:"primary_skill_id,omitempty"`
}

type createSessionSolutionRequest struct {
	Anonymous          bool                 `json:"anonymous"`
	SolutionRef        *createSolutionRef   `json:"solution_ref"`
	SolutionID         *string              `json:"solution_id"`
	SolutionAssetID    *string              `json:"session_solution_asset_id"`
	SolutionFiles      []createSolutionFile `json:"session_solution_files"`
	SolutionSnapshotID *string              `json:"solution_snapshot_session_id"`
	BizRoleID          *string              `json:"biz_role_id"`
	ChatGroupID        *string              `json:"chat_group_id"`
}

type createSolutionRef struct {
	Source string  `json:"source"`
	Name   string  `json:"name"`
	Org    *string `json:"org,omitempty"`
}

type createSolutionFile struct {
	Path       string  `json:"path"`
	Content    *string `json:"content"`
	Encoding   string  `json:"encoding"`
	Executable bool    `json:"executable"`
}

type createMCPSource struct {
	createPublicMCPSource
	BearerToken *string `json:"bearer_token"`
}

type createPublicMCPSource struct {
	ID           string   `json:"id"`
	URL          string   `json:"url"`
	Description  string   `json:"description"`
	Exposure     string   `json:"exposure"`
	IncludeTools []string `json:"include_tools"`
	EagerTools   []string `json:"eager_tools"`
}

var (
	createMCPID    = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9_-]{0,31}$`)
	createMCPRPCID = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)
)

func decodeCreateSession(input io.Reader) (createSessionRequest, error) {
	defaults := createSessionRequest{
		Initiator: "sdk", CompactionPreference: "default", RuntimeKind: "sandbox",
		MCPSources: []createMCPSource{}, EnabledPlugins: []string{}, DisabledPlugins: []string{},
		ExcludedComputers: []string{},
	}
	request := &defaults
	decoder := json.NewDecoder(input)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&request); err != nil {
		return defaults, err
	}
	if request == nil {
		return defaults, fmt.Errorf("expected a JSON object")
	}
	if _, err := decoder.Token(); err != io.EOF {
		return defaults, fmt.Errorf("expected a single JSON object")
	}
	err := request.validate()
	return *request, err
}

func (request *createSessionRequest) validate() error {
	if request.Initiator != "sdk" && request.Initiator != "ui" {
		return fmt.Errorf("invalid initiator")
	}
	if request.RuntimeKind != "sandbox" && request.RuntimeKind != "lite" {
		return fmt.Errorf("invalid runtime_kind")
	}
	if request.CompactionPreference != "default" && request.CompactionPreference != "economical" {
		return fmt.Errorf("invalid compaction_preference")
	}
	if request.RuntimeType != nil && *request.RuntimeType != "sandbox" ||
		request.DaemonID != "" || request.AgentRuntimeID != "" || request.PrimarySkillID != "" {
		return fmt.Errorf("已废弃的执行参数无法保持旧执行语义，请改用 Solution 和沙盒工具")
	}
	if request.SolutionID != nil && strings.TrimSpace(*request.SolutionID) == "default" {
		request.SolutionID = new("general_chat")
	}
	if ratio := request.CompactionRatio; ratio != nil && (*ratio < 0 || *ratio >= 1) {
		return fmt.Errorf("compaction_ratio must be between 0 (inclusive) and 1 (exclusive)")
	}
	sources := 0
	for _, source := range []*string{request.SolutionID, request.SolutionAssetID, request.SolutionSnapshotID} {
		if derefString(source) != "" {
			sources++
		}
	}
	if ref := request.SolutionRef; ref != nil {
		if ref.Name == "" || !((ref.Source == "builtin" && ref.Org == nil) ||
			(ref.Source == "hub" && ref.Org != nil && *ref.Org != "")) {
			return fmt.Errorf("invalid solution_ref")
		}
		sources++
	}
	if request.SolutionFiles != nil {
		if len(request.SolutionFiles) < 1 || len(request.SolutionFiles) > 10000 {
			return fmt.Errorf("session_solution_files must contain between 1 and 10000 files")
		}
		for i := range request.SolutionFiles {
			file := &request.SolutionFiles[i]
			if file.Path == "" || file.Content == nil {
				return fmt.Errorf("Solution file path and content are required")
			}
			if file.Encoding == "" {
				file.Encoding = "utf-8"
			}
			if file.Encoding != "utf-8" && file.Encoding != "base64" {
				return fmt.Errorf("invalid Solution file encoding")
			}
		}
		sources++
	}
	if request.TemplateID != "" {
		if sources != 0 {
			return fmt.Errorf("template_id 不能与其他 Solution 来源同时填写")
		}
		name := strings.TrimSpace(request.TemplateID)
		switch name {
		case "default":
			name = "general_chat"
		case "skill_editor":
		default:
			return fmt.Errorf("template_id 已废弃且无等价 Solution，请指定 solution_ref")
		}
		request.SolutionRef = &createSolutionRef{Source: "builtin", Name: name}
		request.TemplateID = ""
		sources++
	}
	request.RuntimeType = nil
	if sources > 1 {
		return fmt.Errorf("只能指定一个 Solution 来源")
	}
	if sources == 0 && derefString(request.BizRoleID) != "" {
		return fmt.Errorf("填写 biz_role_id 时，必须提供 Solution 引用或临时上传的 Solution")
	}
	if request.Anonymous {
		if derefString(request.ChatGroupID) != "" || derefString(request.ParentSessionID) != "" {
			return fmt.Errorf("匿名会话不能绑定已有分组或父会话")
		}
		if request.MemoryEnabled != nil && *request.MemoryEnabled {
			return fmt.Errorf("匿名会话不使用个人记忆")
		}
		if len(request.EnabledPlugins)+len(request.DisabledPlugins)+len(request.ExcludedComputers) > 0 {
			return fmt.Errorf("匿名会话不能配置个人插件或电脑")
		}
	}
	if len(request.Env) > 50 {
		return fmt.Errorf("Invalid env: expected a flat string-to-string object")
	}
	for key, value := range request.Env {
		if len(key) > maxEnvNameLen || !envNamePattern.MatchString(key) ||
			value == nil || utf8.RuneCountInString(*value) > 4096 || strings.ContainsRune(*value, 0) {
			return fmt.Errorf("Invalid env: expected a flat string-to-string object")
		}
	}
	if request.MCPSources == nil || request.EnabledPlugins == nil || request.DisabledPlugins == nil || request.ExcludedComputers == nil {
		return fmt.Errorf("MCP sources and resource lists cannot be null")
	}
	if len(request.MCPSources) > 8 {
		return fmt.Errorf("最多只能配置 8 个 MCP 来源")
	}
	seen := make(map[string]bool)
	for i := range request.MCPSources {
		source := &request.MCPSources[i]
		if source.Exposure == "" {
			source.Exposure = "lazy"
		}
		if seen[source.ID] {
			return fmt.Errorf("MCP 来源 ID 不能重复")
		}
		seen[source.ID] = true
		if err := source.validate(); err != nil {
			return err
		}
	}
	return nil
}

func (source *createMCPSource) validate() error {
	if !createMCPID.MatchString(source.ID) || source.ID == "lazy" {
		return fmt.Errorf("无效的 MCP 来源 ID")
	}
	parsed, err := url.Parse(source.URL)
	if err != nil || parsed.User != nil || strings.ContainsAny(source.URL, "?#") ||
		utf8.RuneCountInString(source.URL) > 2048 {
		return fmt.Errorf("MCP URL 不允许凭据、query 或 fragment")
	}
	http := (parsed.Scheme == "http" || parsed.Scheme == "https") && parsed.Hostname() != ""
	rpc := parsed.Scheme == "blade-rpc" && parsed.Path == "" && createMCPRPCID.MatchString(parsed.Host)
	if !http && !rpc {
		return fmt.Errorf("MCP URL 必须使用 HTTP、HTTPS 或应用 RPC 来源")
	}
	if source.Exposure != "lazy" && source.Exposure != "eager" {
		return fmt.Errorf("invalid MCP exposure")
	}
	if source.EagerTools == nil {
		source.EagerTools = []string{}
	}
	if utf8.RuneCountInString(source.Description) > 4000 ||
		(source.BearerToken != nil && (*source.BearerToken == "" || utf8.RuneCountInString(*source.BearerToken) > 4096)) {
		return fmt.Errorf("invalid MCP description or credential")
	}
	for _, tools := range [][]string{source.IncludeTools, source.EagerTools} {
		seen := make(map[string]bool)
		if len(tools) > 128 {
			return fmt.Errorf("MCP 工具名无效或重复")
		}
		for _, name := range tools {
			if name == "" || utf8.RuneCountInString(name) > 128 || seen[name] {
				return fmt.Errorf("MCP 工具名无效或重复")
			}
			seen[name] = true
		}
	}
	return nil
}
