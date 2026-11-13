package server

// This fixture exercises the real runner/lazy dispatcher and PA publication.
// The model, provider HTTP and sandbox provisioning are controlled test peers.
import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/lazytools"
	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/blade-hq/blade-agent/ba/internal/host/workspace"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	runnertools "github.com/blade-hq/blade-agent/ba/internal/runner/tools"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func paEmailSpec(spec *serverapi.RunSpec, lookup serverapi.Lookup) {
	if !strings.Contains(string(lookup.Input), "email-real-path") {
		return
	}
	spec.MaxTurns = 6
	spec.ToolNames["lazy_tool_search"] = "lazy:search"
	spec.ToolNames["lazy_tool_run"] = "lazy:run"
	spec.SandboxServiceSpec = &serverapi.SandboxServiceSpec{}
}
func paEmailModel(ctx context.Context, req llm.Request) (llm.Message, bool) {
	raw, _ := json.Marshal(req.Messages)
	if !strings.Contains(string(raw), "email-real-path") {
		return llm.Message{}, false
	}
	var messages []struct {
		Role    string `json:"role"`
		Content any    `json:"content"`
	}
	_ = json.Unmarshal(raw, &messages)
	tools := 0
	trigger := false
	for _, m := range messages {
		if m.Role == "user" {
			b, _ := json.Marshal(m.Content)
			trigger = strings.Contains(string(b), "email-real-path")
			tools = 0
		}
		if m.Role == "tool" {
			tools++
		}
	}
	if !trigger {
		return llm.Message{}, false
	}
	if tools >= 3 || (tools >= 2 && llm.CallIdentityFromContext(ctx).SessionID == "web-mail01") {
		return llm.Message{Role: "assistant", Content: "done"}, true
	}
	call := llm.ToolCall{ID: fmt.Sprintf("email-%s-%d", llm.CallIdentityFromContext(ctx).RequestID, tools), Type: "function"}
	var args map[string]any
	switch tools {
	case 0:
		call.Function.Name = "lazy_tool_search"
		args = map[string]any{"query": "平台邮箱 send_email"}
	case 1:
		call.Function.Name = "lazy_tool_run"
		args = map[string]any{"tool": lazytools.ID("plugin:"+pluginconfig.FallbackEmailName+"/mail", "send_email"), "arguments": map[string]any{"request_id": call.ID, "to": []string{"test@example.com"}, "subject": "真实链路验收", "body": "runner邮件正文", "attachments": []any{map[string]any{"filename": "report.txt", "path": "uploads/report.txt"}}}}
	default:
		call.Function.Name = "send_user_message"
		args = map[string]any{"requestId": call.ID, "messages": []any{map[string]any{"content": "email-real-path: provider accepted; report.txt attached"}}}
	}
	b, _ := json.Marshal(args)
	call.Function.Arguments = string(b)
	return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}}, true
}

type paEmailTools struct {
	loop.Tool
	pa paWaitTools
}

func (p paEmailTools) Call(ctx context.Context, a, name, call string, args map[string]any) loop.ToolResult {
	if strings.HasPrefix(name, "lazy:") {
		return p.Tool.Call(ctx, a, name, call, args)
	}
	return p.pa.Call(ctx, a, name, call, args)
}

func configurePAEmail(t *testing.T, ctx context.Context, db *sql.DB, root string, mux *http.ServeMux, store *sessionmcp.Store, dispatcher *sessionmcp.Dispatcher, baseNew func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (loop.Tool, error)) func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (loop.Tool, error) {
	config, e := pluginconfig.New(ctx, db, filepath.Join(root, "email-secrets"), filepath.Join(root, "email-control"))
	if e != nil {
		t.Fatal(e)
	}
	var mu sync.Mutex
	count := 0
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		count++
		mu.Unlock()
		fmt.Fprint(w, `{"id":"fixture-email"}`)
	}))
	t.Cleanup(provider.Close)
	service := &pluginconfig.EmailService{Store: config, Endpoint: provider.URL, HTTP: provider.Client()}
	dispatcher.NativeActions = map[string]map[string]sessionmcp.NativeAction{pluginconfig.FallbackEmailName: {"send_email": fallbackEmailAction(service, fallbackEmailAttachmentReader(&WorkspaceFileHandlers{Resolver: workspace.NewResolver(root)}))}}

	// The existing application connector remains available; native mail owns no
	// sandbox transport or credentials. The fixture file reader is local only.
	mux.HandleFunc("POST /fixture/email/setup", func(w http.ResponseWriter, r *http.Request) {
		store.Config = pluginConfigurationProvider{config}
		store.Connections = config
		store.FallbackEmail = service
		store.Local = &sessionmcp.LocalConnectors{BuiltinRoot: "builtin/connectors", CacheRoot: filepath.Join(root, "email-cache"), UserHome: func(context.Context, string) (string, error) { return filepath.Join(root, "home"), nil }}
		if _, err := db.Exec(`INSERT INTO users(id,username,password_hash,created_at,display_name) VALUES('u','email-fixture','','2026-11-12','User') ON CONFLICT(id) DO NOTHING`); err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		key := "fixture-key"
		_, e := service.Configure(ctx, true, &key)
		if e == nil {
			item, err := store.Local.Resolve(ctx, "u", pluginconfig.FallbackEmailName)
			e = err
			if e == nil {
				_, e = config.BeginConnection(ctx, pluginconfig.Identity{UserID: "u"}, pluginconfig.FallbackEmailName, item.Package.AuthorizationDigest, 0)
			}
		}
		if e == nil {
			_, e = dispatcher.AdmitAndDispatch(ctx, sessionmcp.Identity{UserID: "u", SessionID: "user:u"}, "plugin:"+pluginconfig.FallbackEmailName+"/mail", "connection_connect", map[string]any{}, sessionmcp.ConnectionPurpose)
		}
		if e != nil {
			http.Error(w, e.Error(), 500)
			return
		}
		w.WriteHeader(204)
	})
	mux.HandleFunc("GET /fixture/email/facts", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{"provider_submissions": count})
	})
	// A private HTTP peer uses production gateway handlers and serverapi client.
	internalMux := http.NewServeMux()
	internalMux.Handle("POST /api/internal/runner/plugins/{operation}", &pluginDispatchHandler{DB: db, Store: store, Dispatcher: dispatcher})
	internal := httptest.NewServer(internalMux)
	t.Cleanup(internal.Close)
	api, e := serverapi.New(internal.URL, make([]byte, 32))
	if e != nil {
		t.Fatal(e)
	}
	api.EnablePluginGateway(internal.URL)
	return func(ctx context.Context, spec serverapi.RunSpec, credential serverapi.Credential, env map[string]string) (loop.Tool, error) {
		pa, e := baseNew(ctx, spec, credential, env)
		if e != nil || spec.SandboxServiceSpec == nil {
			return pa, e
		}
		lazy, e := runnertools.New(ctx, spec, credential, env, api, make([]byte, 32), root)
		if e != nil {
			return nil, e
		}
		return paEmailTools{Tool: lazy, pa: pa.(paWaitTools)}, nil
	}
}

// The native connector must be installed before configurePAEmail creates its
// first connection, while the application RPC transport remains unchanged.
func paEmailConnector(root string, next sessionmcp.Connector, store *sessionmcp.Store) sessionmcp.Connector {
	return func(ctx context.Context, id sessionmcp.Identity, a sessionmcp.Admission) (*mcp.ClientSession, error) {
		if a.Plugin != pluginconfig.FallbackEmailName {
			return next(ctx, id, a)
		}
		files := &WorkspaceFileHandlers{Resolver: workspace.NewResolver(root)}
		return fallbackEmailConnector(store.FallbackEmail, fallbackEmailAttachmentReader(files), next)(ctx, id, a)
	}
}
