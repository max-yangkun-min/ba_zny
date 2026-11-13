package sessionmcp

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/google/jsonschema-go/jsonschema"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/actiongate"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const Namespace = "cn.com.bladeai.agent/"

// Identity is supplied by the authenticated gateway, never tool arguments.
type Identity struct {
	UserID    string
	SessionID string
}

type Purpose string

const (
	AgentPurpose      Purpose = "agent"
	CatalogPurpose    Purpose = "catalog"
	WebPurpose        Purpose = "web"
	EntityPurpose     Purpose = "entity"
	ResourcePurpose   Purpose = "resource"
	ConnectionPurpose Purpose = "connection"
)

// Admission is a fresh authoritative read for this invocation. It must not
// come from the run's frozen catalog or from a client-provided descriptor.
type Admission struct {
	toolsChanged            func()
	ID                      string
	Plugin                  string
	Server                  string
	Description             string
	Status                  string
	Digest                  string
	Revision                string
	Generation              string
	Transport               string
	URL                     string
	BearerToken             string
	Headers                 map[string]string
	Credentials             map[string]any
	CredentialRevision      string
	Files                   map[string]any
	IncludeTools            []string
	DisabledTools           []string
	Environment             map[string]string
	Definition              *ServerDefinition
	PackageRoot             string
	Mentions, Context       *EntityTool
	Evidence                []EntityTool
	DisplayName, Icon       string
	Sensitive               []string
	ManagedOperationEffects map[string]string
	RuleGroups              []RuleSetting
	RuleValues              map[string]string
	RulesFingerprint        string
	Guide                   *ConnectorGuide
	Connector               *ConnectorDefinition
	ConnectionAccount       string
	ConnectionState         map[string]any
	ConnectionDigest        string
	ConnectionRevision      int64
	RemoteNetworkPolicy     map[string]any
	FixedArguments          map[string]any
	PublicBinding           *PublicBinding
	DeploymentEndpoint      bool
	// Supplied only by the trusted managed SW binding, never package metadata.
	ExpandedToolCatalog  bool
	ManagedArtifactFiles bool
	// The trusted Host may isolate an optional managed remote's discovery fault.
	IsolateDiscoveryFailure bool
}

// PublicBinding contains only the identity that owns external references. It
// must never contain transport credentials or become injected tool authority.
type PublicBinding struct {
	ConnectionID string `json:"connection_id"`
	AppID        string `json:"app_id,omitempty"`
	AccountLabel string `json:"account_label,omitempty"`
}

type Entry struct {
	Rules            []RuleSetting `json:"rules,omitempty"`
	GuideDescription string        `json:"guide_description,omitempty"`
	// Internal admission policy, never supplied by a public source descriptor.
	IsolateDiscoveryFailure bool           `json:"-"`
	PublicBinding           *PublicBinding `json:"public_binding,omitempty"`
	Entities                bool           `json:"entities,omitempty"`
	DisplayName             string         `json:"display_name,omitempty"`
	ID                      string         `json:"id"`
	Description             string         `json:"description"`
	Status                  string         `json:"status"`
}

type Authority interface {
	List(context.Context, Identity) ([]Entry, error)
	Admit(context.Context, Identity, string, Purpose) (Admission, error)
	Expire(context.Context, Identity, Admission) error
}

// Connector owns transport setup; stdio is provided by Go execution, HTTP
// uses the pinned network policy, and hosted HTTP checks applied generation.
type Connector func(context.Context, Identity, Admission) (*mcp.ClientSession, error)

type connectionKey struct {
	Identity
	Source, Digest, Revision, CredentialRevision, Generation string
}

type connection struct {
	idle    *time.Timer
	session *mcp.ClientSession
	refs    int
	retired bool
	ready   chan struct{}
	err     error
}

// NativeAction binds host-owned preparation and sending to the same dispatch
// lock and approval boundary as remote connectors. Frozen data is never parsed
// from tool arguments or MCP metadata.
type NativeAction struct {
	Prepare func(context.Context, Identity, map[string]any, map[string]any) (map[string]any, actiongate.Preview, error)
	Execute func(context.Context, Identity, map[string]any, map[string]any) (*mcp.CallToolResult, error)
}
type Dispatcher struct {
	NativeActions map[string]map[string]NativeAction
	Actions       *actiongate.Store
	Files         FileAccess
	authority     Authority
	connect       Connector
	mu            sync.Mutex
	connections   map[connectionKey]*connection
	closed        bool
	catalogs      *catalogObserver
}

func NewDispatcher(authority Authority, connector Connector) *Dispatcher {
	d := &Dispatcher{authority: authority, connect: connector, connections: make(map[connectionKey]*connection)}
	d.catalogs = newCatalogObserver(d)
	return d
}

func (d *Dispatcher) List(ctx context.Context, identity Identity) ([]Entry, error) {
	if identity.UserID == "" || identity.SessionID == "" {
		return nil, errors.New("会话身份不可用")
	}
	entries, err := d.authority.List(ctx, identity)
	if err == nil {
		visible := map[string]bool{}
		for _, entry := range entries {
			visible[entry.ID] = true
		}
		d.retire(identity, func(source string) bool { return !visible[source] })
	}
	return entries, err
}

func invocationMeta(identity Identity, admitted Admission) mcp.Meta {
	meta := mcp.Meta{
		Namespace + "user":                identity.UserID,
		Namespace + "session":             identity.SessionID,
		Namespace + "credentials":         admitted.Credentials,
		Namespace + "credential_revision": admitted.CredentialRevision,
		Namespace + "files":               admitted.Files,
	}
	if admitted.Connector != nil {
		if admitted.Connector.Authorization != nil && admitted.Connector.Authorization.Type == "browser" {
			meta[Namespace+"browser_session"] = identity.SessionID
		}
		if admitted.RemoteNetworkPolicy != nil {
			meta[Namespace+"network_policy"] = admitted.RemoteNetworkPolicy
		}
		meta[Namespace+"connection_state"] = admitted.ConnectionState
		meta[Namespace+"connection_revision"] = admitted.ConnectionRevision
	}
	return meta
}

func connectionID(identity Identity, admitted Admission) connectionKey {
	return connectionKey{identity, admitted.ID, admitted.Digest, admitted.Revision, admitted.CredentialRevision, admitted.Generation}
}

func (d *Dispatcher) acquire(ctx context.Context, identity Identity, admitted Admission, setupTimeout time.Duration) (*connection, error) {
	if admitted.Transport == "stdio" && setupTimeout < 120*time.Second {
		setupTimeout = 120 * time.Second
	}
	key := connectionID(identity, admitted)
	d.mu.Lock()
	if d.closed {
		d.mu.Unlock()
		return nil, errors.New("插件服务暂时不可用")
	}
	for previous, entry := range d.connections {
		sameOwner := previous.Identity == identity && previous.Source == key.Source && previous != key
		if admitted.Transport == "stdio" && admitted.Plugin != "" && previous.Identity == identity && strings.HasPrefix(previous.Source, "plugin:"+admitted.Plugin+"/") {
			sameOwner = previous.Digest != key.Digest || previous.Revision != key.Revision || previous.CredentialRevision != key.CredentialRevision || previous.Generation != key.Generation
		}
		if sameOwner {
			wasRetired := entry.retired
			entry.retired = true
			if entry.refs == 0 && entry.session != nil && !wasRetired {
				go func(previous connectionKey, entry *connection) {
					_ = entry.session.Close()
					d.mu.Lock()
					if d.connections[previous] == entry {
						delete(d.connections, previous)
					}
					d.mu.Unlock()
				}(previous, entry)
			}
			if admitted.Transport == "stdio" {
				d.mu.Unlock()
				return nil, ErrUpdating
			}
		}
	}
	entry := d.connections[key]
	if entry != nil && entry.retired {
		d.mu.Unlock()
		return nil, ErrUpdating
	}
	owner := entry == nil
	if owner {
		entry = &connection{ready: make(chan struct{})}
		d.connections[key] = entry
	}
	if entry.idle != nil {
		entry.idle.Stop()
		entry.idle = nil
	}
	entry.refs++
	d.mu.Unlock()
	if owner {
		admitted.toolsChanged = func() { d.catalogs.invalidate(identity, admitted) }
		setup, cancel := context.WithTimeout(ctx, setupTimeout)
		session, err := d.connect(setup, identity, admitted)
		cancel()
		d.mu.Lock()
		entry.session, entry.err = session, err
		entry.retired = entry.retired || err != nil || d.closed
		close(entry.ready)
		d.mu.Unlock()
	} else {
		select {
		case <-entry.ready:
		case <-ctx.Done():
			d.release(identity, admitted, entry, false)
			return nil, ctx.Err()
		}
	}
	d.mu.Lock()
	err, retired := entry.err, entry.retired
	d.mu.Unlock()
	if err != nil || retired {
		d.release(identity, admitted, entry, true)
		if err != nil {
			return nil, err
		}
		return nil, ErrUpdating
	}
	return entry, nil
}

func (d *Dispatcher) release(identity Identity, admitted Admission, entry *connection, failed bool) {
	d.mu.Lock()
	entry.refs--
	entry.retired = entry.retired || failed
	closeNow := entry.retired && entry.refs == 0
	key := connectionID(identity, admitted)
	session := entry.session
	if !entry.retired && entry.refs == 0 {
		entry.idle = time.AfterFunc(10*time.Minute, func() { d.expireIdle(key, entry) })
	}
	d.mu.Unlock()
	if closeNow {
		if session != nil {
			_ = session.Close()
		}
		d.mu.Lock()
		if d.connections[key] == entry {
			delete(d.connections, key)
		}
		d.mu.Unlock()
	}
}

func (d *Dispatcher) admitted(ctx context.Context, identity Identity, id string, purpose Purpose) (Admission, error) {
	if identity.UserID == "" || identity.SessionID == "" || id == "" {
		return Admission{}, errors.New("插件或会话身份不可用")
	}
	admitted, err := d.authority.Admit(ctx, identity, id, purpose)
	if err != nil {
		d.retire(identity, func(source string) bool { return source == id })
		return Admission{}, err
	}
	if admitted.ID != id {
		return Admission{}, errors.New("插件授权来源不匹配")
	}
	return admitted, nil
}

func visibleTool(admitted Admission, name string) bool {
	for _, disabled := range admitted.DisabledTools {
		if disabled == name {
			return false
		}
	}

	if admitted.IncludeTools == nil {
		return true
	}
	for _, allowed := range admitted.IncludeTools {
		if allowed == name {
			return true
		}
	}
	return false
}

func (d *Dispatcher) Inspect(ctx context.Context, identity Identity, id string, purpose Purpose) ([]*mcp.Tool, error) {
	return d.inspect(ctx, identity, id, purpose, 20*time.Second)
}
func (d *Dispatcher) inspect(ctx context.Context, identity Identity, id string, purpose Purpose, setupTimeout time.Duration) ([]*mcp.Tool, error) {
	admitted, err := d.admitted(ctx, identity, id, purpose)
	if err != nil {
		return nil, err
	}
	return d.inspectAdmitted(ctx, identity, admitted, purpose, setupTimeout)
}

func (d *Dispatcher) inspectAdmitted(ctx context.Context, identity Identity, admitted Admission, purpose Purpose, setupTimeout time.Duration) ([]*mcp.Tool, error) {
	entry, err := d.acquire(ctx, identity, admitted, setupTimeout)
	if err != nil {
		return nil, err
	}
	tools, err := listToolsForAdmission(ctx, entry.session, invocationMeta(identity, admitted), admitted)
	d.release(identity, admitted, entry, err != nil)
	if err != nil {
		return nil, err
	}
	visible := make([]*mcp.Tool, 0, len(tools))
	for _, tool := range tools {
		if visibleTool(admitted, tool.Name) && toolVisibleTo(tool, purpose) {
			hideFixedArguments(tool, admitted.FixedArguments)
			if admitted.ManagedArtifactFiles {
				describeArtifactFiles(tool)
			}
			redactToolDefinition(tool, admitted.Sensitive)
			visible = append(visible, describeConnectorRule(tool, admitted))
		}
	}
	if purpose == AgentPurpose {
		d.catalogs.observe(identity, admitted, visible)
	}
	return withGuideTool(visible, admitted), nil
}

// AdmitAndDispatch is the sole execution admission boundary for agents, web
// tools, entity loaders and continued/child runs. Arguments are business data;
// they cannot replace the trusted identity, destination or request metadata.
func (d *Dispatcher) AdmitAndDispatch(ctx context.Context, identity Identity, id, name string, arguments map[string]any, purpose Purpose) (*mcp.CallToolResult, error) {
	admitted, err := d.admitted(ctx, identity, id, purpose)
	if err != nil {
		return nil, err
	}
	return d.dispatch(ctx, identity, admitted, name, arguments, purpose)
}

// ErrUpdating means no new tool call has started: the old stdio process is draining.
const ErrUpdating AdmissionError = "插件正在更新，请稍后重试"

func (d *Dispatcher) acquireForPurpose(ctx context.Context, identity Identity, admitted Admission, purpose Purpose) (*connection, error) {
	if purpose != ConnectionPurpose && purpose != CatalogPurpose {
		return d.acquire(ctx, identity, admitted, 20*time.Second)
	}
	wait, cancel := context.WithTimeout(ctx, 120*time.Second)
	defer cancel()
	for {
		entry, err := d.acquire(wait, identity, admitted, 20*time.Second)
		if !errors.Is(err, ErrUpdating) {
			return entry, err
		}
		select {
		case <-wait.Done():
			return nil, ErrUpdating
		case <-time.After(50 * time.Millisecond):
		}
	}
}

func (d *Dispatcher) dispatch(ctx context.Context, identity Identity, admitted Admission, name string, arguments map[string]any, purpose Purpose) (*mcp.CallToolResult, error) {
	if name == ConnectorGuideTool && admitted.Guide != nil {
		return readGuideResult(admitted, arguments)
	}
	if admitted.Connector != nil {
		if locker, ok := d.authority.(interface {
			LockConnectorDispatch(context.Context, Identity, string) (func(), error)
		}); ok {
			unlock, err := locker.LockConnectorDispatch(ctx, identity, admitted.ID)
			if err != nil {
				return nil, err
			}
			if unlock != nil {
				defer unlock()
			}
			// The prior admission can have waited behind another state-returning call.
			fresh, err := d.admitted(ctx, identity, admitted.ID, purpose)
			if err != nil {
				return nil, err
			}
			admitted = fresh
		}
	}

	if purpose == EntityPurpose {
		declared := (admitted.Mentions != nil && admitted.Mentions.Server == admitted.Server && admitted.Mentions.Tool == name) || (admitted.Context != nil && admitted.Context.Server == admitted.Server && admitted.Context.Tool == name)
		if !declared {
			return nil, domainError("此工具未声明条目用途")
		}
	}
	if admitted.RuleValues[name] == "off" {
		return nil, domainError("用户已在连接器设置中关闭此操作")
	}
	if name == "" || !visibleTool(admitted, name) {
		return nil, errors.New("工具未对当前会话开放")
	}
	encoded, err := json.Marshal(arguments)
	if err != nil || len(encoded) > 4<<20 {
		return nil, errors.New("工具参数不可用或超过上限")
	}
	if preparer, ok := d.authority.(interface {
		PrepareManagedInvocation(context.Context, Identity, Admission, string, map[string]any) (Admission, error)
	}); ok {
		var err error
		admitted, err = preparer.PrepareManagedInvocation(ctx, identity, admitted, name, arguments)
		if err != nil {
			if result := authorizationErrorResult(ctx, err); result != nil {
				return result, nil
			}
			return nil, err
		}
	}
	if len(admitted.FixedArguments) > 0 {
		arguments, err = withFixedArguments(arguments, admitted.FixedArguments)
		if err != nil {
			return nil, err
		}
		encoded, err = json.Marshal(arguments)
		if err != nil {
			return nil, err
		}
	}
	request, hasFileRequest := ctx.Value(fileRequestKey{}).(FileRequest)
	hasFileRequest = hasFileRequest && (len(request.Read) > 0 || request.Write != "")
	if admitted.ManagedArtifactFiles && hasFileRequest {
		preflight, ok := d.Files.(ArtifactFileAccess)
		if !ok {
			return nil, domainError("托管文件传输暂不可用")
		}
		if err := preflight.CheckArtifactRequest(ctx, identity, admitted, arguments, request); err != nil {
			return nil, err
		}
	}
	native, nativeOK := d.NativeActions[admitted.Plugin][name]
	var frozen map[string]any
	var preview *actiongate.Preview
	if nativeOK {
		var original map[string]any
		if permit := approvedAction(ctx); permit != nil {
			original = permit.Call.Frozen
		}
		var preparedPreview actiongate.Preview
		frozen, preparedPreview, err = native.Prepare(ctx, identity, arguments, original)
		if err != nil {
			return nil, err
		}
		preview = &preparedPreview
	}
	if pending, e := d.checkAction(ctx, identity, admitted, name, arguments, purpose, frozen, preview); pending != nil || e != nil {
		return pending, e
	}

	entry, err := d.acquireForPurpose(ctx, identity, admitted, purpose)
	if err != nil {
		return nil, err
	}
	tools, err := listToolsForAdmission(ctx, entry.session, invocationMeta(identity, admitted), admitted)
	if err != nil {
		d.release(identity, admitted, entry, true)
		return nil, err
	}
	var files FileCall
	if admitted.ManagedArtifactFiles && hasFileRequest {
		if d.Files == nil {
			d.release(identity, admitted, entry, false)
			return nil, domainError("文件服务暂时不可用")
		}
		files, err = d.Files.Begin(ctx, identity, admitted, request)
		if err != nil {
			d.release(identity, admitted, entry, false)
			return nil, err
		}
		defer files.Close()
		if _, ok := files.(ArtifactFileCall); !ok {
			d.release(identity, admitted, entry, false)
			return nil, domainError("托管文件传输暂不可用")
		}
	}
	allowed := false
	for _, tool := range tools {
		if tool.Name == name && toolVisibleTo(tool, purpose) {
			encodedSchema, _ := json.Marshal(tool.InputSchema)
			var schema jsonschema.Schema
			if err = json.Unmarshal(encodedSchema, &schema); err != nil {
				break
			}
			var validator *jsonschema.Resolved
			validator, err = schema.Resolve(&jsonschema.ResolveOptions{Loader: func(*url.URL) (*jsonschema.Schema, error) { return nil, errors.New("外部参数定义不可用") }})
			if err != nil {
				break
			}
			if arguments == nil {
				arguments = map[string]any{}
			}
			if adapter, ok := files.(ArtifactFileCall); ok {
				arguments, err = adapter.Prepare(tool, arguments)
				if err != nil {
					break
				}
				encoded, err = json.Marshal(arguments)
				if err != nil {
					break
				}
			}
			var decoded any
			_ = json.Unmarshal(encoded, &decoded)
			if decoded == nil {
				decoded = map[string]any{}
			}
			if err = validator.Validate(decoded); err != nil {
				break
			}
			allowed = true
			break
		}
	}
	if !allowed {
		d.release(identity, admitted, entry, false)
		if err != nil {
			return nil, err
		}
		return nil, errors.New("工具未对当前用途开放")
	}
	if nativeOK {
		d.release(identity, admitted, entry, false)
		if permit := approvedAction(ctx); permit != nil {
			if err := d.Actions.StartRemote(ctx, *permit); err != nil {
				return nil, err
			}
		}
		return native.Execute(ctx, identity, arguments, frozen)
	}

	if files == nil && hasFileRequest {
		if d.Files == nil {
			d.release(identity, admitted, entry, false)
			return nil, domainError("文件服务暂时不可用")
		}
		files, err = d.Files.Begin(ctx, identity, admitted, request)
		if err != nil {
			d.release(identity, admitted, entry, false)
			return nil, err
		}
		defer files.Close()
	}
	if files != nil {
		admitted.Files = files.Meta()
		admitted.Sensitive = append(admitted.Sensitive, files.Secrets()...)
	}
	meta := invocationMeta(identity, admitted)
	call := InvocationFromContext(ctx)
	meta["executionId"], meta["requestId"], meta["toolCallId"], meta["innerCallId"] = call.ExecutionID, call.RequestID, call.ToolCallID, call.InnerCallID
	if permit := approvedAction(ctx); permit != nil {
		if err := d.Actions.StartRemote(ctx, *permit); err != nil {
			d.release(identity, admitted, entry, false)
			return nil, err
		}
	}
	result, err := entry.session.CallTool(ctx, &mcp.CallToolParams{Name: name, Arguments: arguments, Meta: meta})
	d.release(identity, admitted, entry, err != nil)
	if err != nil {
		return nil, err
	}
	var fileMetadata map[string]any
	if admitted.Connector != nil {
		private := result.Meta[Namespace+"connection_state"]
		if recorder, ok := d.authority.(interface {
			RecordConnectionResult(context.Context, Identity, Admission, Purpose, *mcp.CallToolResult) error
		}); ok {
			if err := recorder.RecordConnectionResult(ctx, identity, admitted, purpose, result); err != nil {
				return nil, err
			}
		} else {
			return nil, domainError("连接器状态服务暂时不可用")
		}
		admitted.Sensitive = append(admitted.Sensitive, connectionSecrets(private)...)
	}
	if files != nil && !result.IsError {
		if adapter, ok := files.(ArtifactFileCall); ok {
			if err := adapter.Complete(result); err != nil {
				return nil, err
			}
		}
		metadata, fileErr := files.Finish()
		if fileErr != nil {
			return nil, fileErr
		}
		fileMetadata = metadata
	}
	if result.IsError && admitted.Connector == nil {
		status, _ := result.Meta[Namespace+"auth"].(map[string]any)
		if status["status"] == "login_required" {
			if err := d.authority.Expire(ctx, identity, admitted); err != nil {
				return nil, err
			}
		}
	}
	managedAuthorizationResult(ctx, result, admitted, name)
	evidence := trustedEvidence(ctx, result, admitted, name)
	redactResult(result, admitted.Sensitive)
	trustedFileResult(result, fileMetadata)
	if len(evidence) > 0 {
		if result.Meta == nil {
			result.Meta = mcp.Meta{}
		}
		result.Meta[Namespace+"evidence"] = evidence
	}
	return result, nil
}

func (d *Dispatcher) ReadResource(ctx context.Context, identity Identity, id, uri string) (*mcp.ReadResourceResult, error) {
	if uri == ConnectorGuideURI {
		admitted, err := d.admitted(ctx, identity, id, AgentPurpose)
		if err != nil {
			return nil, err
		}
		if admitted.Guide == nil || admitted.Status != "可用" {
			return nil, domainError("连接器说明书不可用，请先连接账号")
		}
		return &mcp.ReadResourceResult{Contents: []*mcp.ResourceContents{{URI: uri, MIMEType: "text/markdown", Text: admitted.Guide.Content}}}, nil
	}
	admitted, err := d.admitted(ctx, identity, id, ResourcePurpose)
	if err != nil {
		return nil, err
	}
	entry, err := d.acquire(ctx, identity, admitted, 20*time.Second)
	if err != nil {
		return nil, err
	}
	if err := d.markResourcePrivate(ctx, identity, admitted); err != nil {
		d.release(identity, admitted, entry, false)
		return nil, err
	}
	result, err := entry.session.ReadResource(ctx, &mcp.ReadResourceParams{URI: uri, Meta: invocationMeta(identity, admitted)})
	d.release(identity, admitted, entry, err != nil)
	if result != nil {
		result.Meta = nil
		for _, resource := range result.Contents {
			if resource == nil {
				continue
			}
			ui, hasUI := resource.Meta["ui"]
			redactResource(resource, admitted.Sensitive)
			// Preserve only the public MCP App presentation/CSP contract.
			if hasUI {
				resource.Meta = mcp.Meta{"ui": redactValue(ui, admitted.Sensitive)}
			}
		}
	}
	return result, err
}

func (d *Dispatcher) Close() error {
	d.catalogs.close()
	d.mu.Lock()
	d.closed = true
	entries := d.connections
	d.connections = make(map[connectionKey]*connection)
	var sessions []*mcp.ClientSession
	for _, entry := range entries {
		entry.retired = true
		if entry.session != nil {
			sessions = append(sessions, entry.session)
		}
	}
	d.mu.Unlock()
	for _, session := range sessions {
		_ = session.Close()
	}
	return nil
}

func (d *Dispatcher) retire(identity Identity, matches func(string) bool) {
	d.mu.Lock()
	for key, entry := range d.connections {
		if key.Identity == identity && matches(key.Source) && !entry.retired {
			entry.retired = true
			if entry.refs == 0 && entry.session != nil {
				go func(key connectionKey, entry *connection) {
					_ = entry.session.Close()
					d.mu.Lock()
					if d.connections[key] == entry {
						delete(d.connections, key)
					}
					d.mu.Unlock()
				}(key, entry)
			}
		}
	}
	d.mu.Unlock()
}

func safeToolMeta(meta mcp.Meta) mcp.Meta {
	ui, ok := meta["ui"].(map[string]any)
	if !ok {
		return nil
	}
	retained := map[string]any{}
	for _, key := range []string{"resourceUri", "resourceURI", "visibility"} {
		if value, ok := ui[key]; ok {
			retained[key] = value
		}
	}
	return mcp.Meta{"ui": retained}
}
func toolVisibleTo(tool *mcp.Tool, purpose Purpose) bool {
	ui, _ := tool.Meta["ui"].(map[string]any)
	raw, exists := ui["visibility"]
	if !exists {
		return true
	}
	values, ok := raw.([]any)
	if !ok {
		return false
	}
	audience := "model"
	if purpose == WebPurpose {
		audience = "app"
	}
	visible := false
	for _, value := range values {
		if value != "model" && value != "app" {
			return false
		}
		visible = visible || value == audience
	}
	return visible
}

func (d *Dispatcher) expireIdle(key connectionKey, entry *connection) {
	d.mu.Lock()
	if entry.refs != 0 || entry.retired || d.connections[key] != entry {
		d.mu.Unlock()
		return
	}
	entry.retired = true
	session := entry.session
	d.mu.Unlock()
	if session != nil {
		_ = session.Close()
	}
	d.mu.Lock()
	if d.connections[key] == entry {
		delete(d.connections, key)
	}
	d.mu.Unlock()
}
