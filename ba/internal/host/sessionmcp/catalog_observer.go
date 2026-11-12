package sessionmcp

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strings"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/lazytools"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const catalogPollInterval = 30 * time.Minute

type catalogObservation struct {
	identity   Identity
	source     string
	rKey       string
	version    string
	lastUsed   time.Time
	timer      *time.Timer
	refreshing bool
	dirty      bool
}

// Observations contain no tool authority: every refresh and invocation re-admits.
type catalogObserver struct {
	mu           sync.Mutex
	d            *Dispatcher
	ctx          context.Context
	cancel       context.CancelFunc
	entries      map[string]*catalogObservation
	lastVersions map[string]string
	now          func() time.Time
}

func newCatalogObserver(d *Dispatcher) *catalogObserver {
	ctx, cancel := context.WithCancel(context.Background())
	return &catalogObserver{
		d:            d,
		ctx:          ctx,
		cancel:       cancel,
		entries:      map[string]*catalogObservation{},
		lastVersions: map[string]string{},
		now:          time.Now,
	}
}

func nonVolatileHeaders(headers map[string]string) map[string]string {
	if len(headers) == 0 {
		return nil
	}
	filtered := make(map[string]string, len(headers))
	for k, v := range headers {
		lower := strings.ToLower(strings.TrimSpace(k))
		if lower == "authorization" || lower == "x-api-key" || strings.HasPrefix(lower, "x-blade-auth") {
			continue
		}
		filtered[k] = v
	}
	return filtered
}

// retentionKey scopes last-known tool-definition digests to the same user,
// session, endpoint, tenant headers, and tool-visibility rules while ignoring
// volatile bearer/credential rotations so async re-verification does not flip
// the catalog digest to empty and back.
func retentionKey(identity Identity, admitted Admission) string {
	if admitted.URL == "" || admitted.Transport == "stdio" {
		return ""
	}
	meta := invocationMeta(identity, admitted)
	delete(meta, Namespace+"credentials")
	delete(meta, Namespace+"credential_revision")
	raw, err := json.Marshal(map[string]any{
		"endpoint": admitted.URL, "transport": admitted.Transport, "identity": identity,
		"headers": nonVolatileHeaders(admitted.Headers), "meta": meta,
		"versions":   []string{admitted.Digest, admitted.Revision, admitted.Generation, admitted.ConnectionDigest},
		"rules":      admitted.RulesFingerprint,
		"include":    admitted.IncludeTools, "disabled": admitted.DisabledTools, "fixed": admitted.FixedArguments,
		"sensitive":  admitted.Sensitive, "expanded": admitted.ExpandedToolCatalog,
		"deployment": admitted.DeploymentEndpoint, "artifacts": admitted.ManagedArtifactFiles,
	})
	if err != nil {
		return ""
	}
	digest := sha256.Sum256(raw)
	return hex.EncodeToString(digest[:])
}

func catalogKey(identity Identity, admitted Admission) string {
	if admitted.URL == "" || admitted.Transport == "stdio" {
		return ""
	}
	// Session metadata is sent to tools/list; sharing by URL alone would mix identities.
	raw, err := json.Marshal(map[string]any{
		"endpoint": admitted.URL, "transport": admitted.Transport, "identity": identity,
		"bearer": admitted.BearerToken, "headers": admitted.Headers, "meta": invocationMeta(identity, admitted),
		"versions": []string{admitted.Digest, admitted.Revision, admitted.CredentialRevision, admitted.Generation, admitted.ConnectionDigest},
		"rules":    admitted.RulesFingerprint,
		"include":  admitted.IncludeTools, "disabled": admitted.DisabledTools, "fixed": admitted.FixedArguments,
		"sensitive": admitted.Sensitive, "expanded": admitted.ExpandedToolCatalog,
		"deployment": admitted.DeploymentEndpoint, "artifacts": admitted.ManagedArtifactFiles,
	})
	if err != nil {
		return ""
	}
	digest := sha256.Sum256(raw)
	return hex.EncodeToString(digest[:])
}

func toolDefinitionVersion(tools []*mcp.Tool) string {
	definitions := make([]lazytools.Tool, 0, len(tools))
	for _, tool := range tools {
		if tool != nil {
			definitions = append(definitions, lazytools.Tool{Tool: tool.Name, Description: tool.Description, InputSchema: tool.InputSchema, OutputSchema: tool.OutputSchema})
		}
	}
	return lazytools.DefinitionVersion(definitions)
}

func (o *catalogObserver) watch(identity Identity, admitted Admission) string {
	key := catalogKey(identity, admitted)
	if o == nil || key == "" {
		return ""
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.ctx.Err() != nil {
		return ""
	}
	entry := o.entries[key]
	if entry == nil {
		rKey := retentionKey(identity, admitted)
		entry = &catalogObservation{identity: identity, source: admitted.ID, rKey: rKey, version: o.lastVersions[rKey]}
		o.entries[key] = entry
		entry.timer = time.AfterFunc(0, func() { o.refresh(key) })
	}
	entry.source = admitted.ID
	entry.lastUsed = o.now()
	return entry.version
}

func (o *catalogObserver) observe(identity Identity, admitted Admission, tools []*mcp.Tool) {
	key := catalogKey(identity, admitted)
	if o == nil || key == "" {
		return
	}
	version := toolDefinitionVersion(tools)
	rKey := retentionKey(identity, admitted)
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.ctx.Err() != nil {
		return
	}
	entry := o.entries[key]
	if entry == nil {
		entry = &catalogObservation{identity: identity, source: admitted.ID, rKey: rKey}
		o.entries[key] = entry
	}
	entry.rKey = rKey
	entry.version = version
	if rKey != "" && version != "" {
		o.lastVersions[rKey] = version
	}
	if !entry.refreshing {
		entry.source = admitted.ID
		entry.lastUsed = o.now()
		if entry.timer != nil {
			entry.timer.Stop()
		}
		entry.timer = time.AfterFunc(catalogPollInterval, func() { o.refresh(key) })
	}
}

func (o *catalogObserver) invalidate(identity Identity, admitted Admission) {
	key := catalogKey(identity, admitted)
	if o == nil || key == "" {
		return
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	entry := o.entries[key]
	if entry == nil || o.ctx.Err() != nil {
		return
	}
	entry.dirty = true
	if !entry.refreshing {
		entry.timer.Stop()
		entry.timer = time.AfterFunc(0, func() { o.refresh(key) })
	}
}

func (o *catalogObserver) refresh(key string) {
	o.mu.Lock()
	entry := o.entries[key]
	if entry == nil || o.ctx.Err() != nil || entry.refreshing {
		o.mu.Unlock()
		return
	}
	entry.timer.Stop()
	if o.now().Sub(entry.lastUsed) >= 2*catalogPollInterval {
		delete(o.entries, key)
		o.mu.Unlock()
		return
	}
	entry.refreshing, entry.dirty = true, false
	identity, source := entry.identity, entry.source
	o.mu.Unlock()

	ctx, cancel := context.WithTimeout(o.ctx, RequestTimeout("search-catalog"))
	admitted, err := o.d.admitted(ctx, identity, source, AgentPurpose)
	if err == nil && catalogKey(identity, admitted) == key {
		_, _ = o.d.inspectAdmitted(ctx, identity, admitted, AgentPurpose, 20*time.Second)
	}
	cancel()

	o.mu.Lock()
	defer o.mu.Unlock()
	if err != nil {
		if entry.rKey != "" {
			delete(o.lastVersions, entry.rKey)
		}
		entry.version = ""
	}
	entry.refreshing = false
	if o.ctx.Err() == nil {
		delay := catalogPollInterval
		if entry.dirty {
			delay = 0
		}
		entry.timer = time.AfterFunc(delay, func() { o.refresh(key) })
	}
}

func (o *catalogObserver) close() {
	if o == nil {
		return
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	o.cancel()
	for _, entry := range o.entries {
		entry.timer.Stop()
	}
	o.entries = map[string]*catalogObservation{}
	o.lastVersions = map[string]string{}
}

// ContextCatalog never discovers remote tools on the Context request path.
func (d *Dispatcher) ContextCatalog(ctx context.Context, identity Identity) ([]lazytools.Source, error) {
	entries, err := d.List(ctx, identity)
	if err != nil {
		return nil, err
	}
	sources := make([]lazytools.Source, 0, len(entries))
	for _, entry := range entries {
		source := lazytools.Source{ID: entry.ID, Description: entry.Description, Status: entry.Status}
		if entry.Status != "暂时不可用" {
			if cached, ok := d.authority.(interface {
				CachedTools(context.Context, Identity, string) ([]*mcp.Tool, bool, error)
			}); ok {
				tools, handled, err := cached.CachedTools(ctx, identity, entry.ID)
				if handled {
					if err == nil && tools != nil {
						source.ToolsVersion = toolDefinitionVersion(tools)
					}
					sources = append(sources, source)
					continue
				}
			}
			if entry.Status == "可用" {
				if admitted, err := d.admitted(ctx, identity, entry.ID, AgentPurpose); err == nil {
					source.ToolsVersion = d.catalogs.watch(identity, admitted)
				}
			}
		}
		sources = append(sources, source)
	}
	return sources, nil
}
