package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/feishu"
	"github.com/blade-hq/blade-agent/ba/internal/host/managedconnectors"
	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestManagedFeishuLoadsSWOperationSchemasAndPreservesBindingOnNativeErrors(t *testing.T) {
	ctx := context.Background()
	base := t.TempDir()
	db, err := sql.Open("sqlite", filepath.Join(base, "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	// SQLite 测试夹具串行复用连接，避免目录观察与状态写入争用数据库锁。
	db.SetMaxOpenConns(1)
	defer db.Close()
	for _, q := range []string{
		sessionmcp.ConnectorRulesSchema,
		`CREATE TABLE users(id TEXT,org_id TEXT)`, `INSERT INTO users VALUES('alice','org'),('bob','org')`,
		`CREATE TABLE sessions(id TEXT,user_id TEXT,plugin_selection TEXT)`, `INSERT INTO sessions VALUES('one','alice','[]'),('foreign','bob','[]')`,
		`CREATE TABLE plugin_installation(org_id TEXT,owner_id TEXT,plugin_id TEXT,digest TEXT,package_root TEXT)`,
		`CREATE TABLE plugin_configuration(org_id TEXT,owner_id TEXT,plugin_id TEXT,scope TEXT,ciphertext TEXT,revision BIGINT,status TEXT,PRIMARY KEY(org_id,owner_id,plugin_id,scope))`,
		`CREATE TABLE connector_connection(owner_id TEXT,connector_id TEXT,org_id TEXT,package_digest TEXT,config_revision BIGINT,revision BIGINT,status TEXT,state_ciphertext TEXT,account_label TEXT,verified_at TEXT,PRIMARY KEY(owner_id,connector_id))`,
	} {
		if _, err = db.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	config, err := pluginconfig.New(ctx, db, filepath.Join(base, "keys"), filepath.Join(base, "control"))
	if err != nil {
		t.Fatal(err)
	}
	var calls, revision, viewCalls atomic.Int32
	revision.Store(1)
	remoteMCP := mcp.NewServer(&mcp.Implementation{Name: "SW", Version: "1"}, nil)
	add := func(name string) {
		mcp.AddTool(remoteMCP, &mcp.Tool{Name: name}, func(_ context.Context, _ *mcp.CallToolRequest, args struct {
			ConnectionID   string            `json:"connection_id"`
			DocumentID     string            `json:"document_id"`
			ReferenceScope map[string]string `json:"reference_scope"`
		}) (*mcp.CallToolResult, any, error) {
			calls.Add(1)
			if args.ConnectionID != "sw-alice" || args.DocumentID != "doc-one" || args.ReferenceScope["app_id"] != "app-origin" {
				t.Error("binding/provenance rewritten", args)
			}
			return &mcp.CallToolResult{IsError: true, Content: []mcp.Content{&mcp.TextContent{Text: `{"error":{"code":"SCOPE_NOT_GRANTED","capability":"docs_get"},"trace_id":"native-trace"}`}}, Meta: mcp.Meta{sessionmcp.Namespace + "auth": map[string]any{"status": "login_required"}, sessionmcp.Namespace + "connection_state": map[string]any{"pat": "forged"}}}, nil, nil
		})
	}
	add("docs_get")
	add("message_reply")
	add("connection_connect")
	add("connection_verify")
	mcpHTTP := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return remoteMCP }, &mcp.StreamableHTTPOptions{JSONResponse: true})
	sw := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer sk-blade-v3-alice" {
			t.Error("current user PAT missing")
		}
		if r.URL.Path == "/mcp" {
			mcpHTTP.ServeHTTP(w, r)
			return
		}
		viewCalls.Add(1)
		operations := []any{map[string]any{"id": "docs_get", "tool_name": "docs_get", "capability_id": "docs_get", "category": "docs", "category_name": "文档", "effect": "read", "name": "读取文档"}, map[string]any{"id": "message_send", "tool_name": "message_send", "capability_id": "bot_send", "category": "im", "category_name": "消息", "effect": "send"}}
		operations = append(operations, map[string]any{"id": "im_messages_create", "tool_name": "im_messages_create", "capability_id": "bot_send", "category": "messages", "category_name": "消息与群组", "effect": "write", "name": "发送机器人富文本或附件消息"})
		if revision.Load() > 1 {
			operations = append(operations, map[string]any{"id": "docs_search", "tool_name": "docs_search", "capability_id": "docs_search", "category": "docs", "category_name": "文档", "effect": "read"})
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"connection_id": "sw-alice", "app_id": "app-current", "connected": true, "phase": "ready", "catalog_revision": "work-v1", "operations": operations, "selected_capabilities": []string{"bot_send"}})
	}))
	defer sw.Close()
	broker := feishu.NewBroker(config, managedconnectors.NewSuperWorkClient(sw.URL))
	store := &sessionmcp.Store{DB: db, Workspace: base, Config: pluginConfigurationProvider{config}, Connections: config, ManagedConnectors: map[string]sessionmcp.ManagedConnector{feishu.Name: {Admission: managedConnectorAdmission(broker), CheckTool: broker.CheckTool, Rules: managedConnectorRules(broker)}}, Local: &sessionmcp.LocalConnectors{BuiltinRoot: "../../../builtin/connectors", CacheRoot: filepath.Join(base, "cache")}}
	_, _, pkg, err := store.PackageFor(ctx, "alice", "org", feishu.Name)
	if err != nil {
		t.Fatal(err)
	}
	id := pluginconfig.Identity{OrgID: "org", UserID: "alice"}
	for _, action := range []managedconnectors.Action{{Action: "authorize"}, {Action: "finish", Capabilities: []string{"bot_send"}}} {
		if _, err = broker.Authorize(ctx, id, pkg.AuthorizationDigest, "sk-blade-v3-alice", action); err != nil {
			t.Fatal(err)
		}
	}
	// Existing deployed bindings predate the rule-routing directory, while their
	// selected capabilities and operation -> capability mapping are already saved.
	connectionBefore, legacy, err := broker.Read(ctx, id)
	if err != nil || len(legacy.OperationCapabilities) == 0 {
		t.Fatal("invalid legacy fixture", legacy, err)
	}
	legacy.OperationRoutes = nil
	if err := broker.Save(ctx, id, connectionBefore, legacy, legacy.AccountLabel); err != nil {
		t.Fatal(err)
	}
	beforeRefresh := viewCalls.Load()
	d := sessionmcp.NewDispatcher(store, sessionmcp.HTTPConnector)
	defer d.Close()
	identity := sessionmcp.Identity{UserID: "alice", SessionID: "one"}
	source := "plugin:" + feishu.Name + "/feishu"
	admitted, err := store.Admit(ctx, identity, source, sessionmcp.AgentPurpose)
	if err != nil || !admitted.ExpandedToolCatalog {
		t.Fatal("managed catalog budget not bound by trusted admission", admitted, err)
	}
	_, refreshed, err := broker.Read(ctx, id)
	if err != nil || len(refreshed.OperationRoutes) == 0 || viewCalls.Load() != beforeRefresh+1 {
		t.Fatal("legacy directory was not fetched and persisted once", refreshed, viewCalls.Load(), err)
	}
	if !slices.Equal(refreshed.Capabilities, legacy.Capabilities) || refreshed.Enabled != legacy.Enabled {
		t.Fatal("directory repair changed execution selection", refreshed)
	}
	if _, err := store.Admit(ctx, identity, source, sessionmcp.AgentPurpose); err != nil || viewCalls.Load() != beforeRefresh+1 {
		t.Fatal("complete directory should not need another SW request", err, viewCalls.Load())
	}
	direct, err := store.SessionTools(ctx, identity)
	if err != nil || len(direct.Tools) != 0 || len(direct.ToolNames) != 0 {
		t.Fatal("managed domain schemas became eager prompt tools", direct, err)
	}
	catalog, err := d.SearchCatalog(ctx, identity)
	if err != nil || len(catalog) != 1 {
		t.Fatal(catalog, err)
	}
	if len(catalog[0].Tools) != 3 || !strings.HasSuffix(catalog[0].Tools[0].Tool, "/docs_get") {
		t.Fatal("SW domain schema missing or lifecycle visible", catalog)
	}
	// Exercise the persisted managed directory + owner settings + admission
	// using the actual SW metadata shape that produced D5's unexpected card.
	if _, err := db.Exec(`UPDATE sessions SET plugin_selection='["connector.builtin.feishu"]' WHERE id='one'`); err != nil {
		t.Fatal(err)
	}
	for _, value := range []string{"allow", "off", "ask"} {
		if _, err := store.ConnectorRules(ctx, identity, feishu.Name, map[string]string{"feishu:im:send": value}); err != nil {
			t.Fatal(err)
		}
		for _, purpose := range []sessionmcp.Purpose{sessionmcp.AgentPurpose, sessionmcp.WebPurpose} {
			current, err := store.Admit(ctx, identity, source, purpose)
			if err != nil {
				t.Fatal(err)
			}
			for _, tool := range []string{"message_send", "message_reply", "im_messages_create"} {
				if current.RuleValues[tool] != value {
					t.Errorf("%s %s rule=%s want=%s", purpose, tool, current.RuleValues[tool], value)
				}
				if value == "off" && slices.Contains(current.IncludeTools, tool) {
					t.Errorf("off tool remains admitted: %s", tool)
				}
			}
		}
	}
	// Managed expansion must happen before rule filtering.
	if _, err := store.ConnectorRules(ctx, identity, feishu.Name, map[string]string{"feishu:docs:read": "off"}); err != nil {
		t.Fatal(err)
	}
	if _, err := d.AdmitAndDispatch(ctx, identity, source, "docs_get", map[string]any{}, sessionmcp.AgentPurpose); err == nil || !strings.Contains(err.Error(), "用户已") {
		t.Fatal("managed expansion bypassed off", err)
	}
	filtered, err := d.SearchCatalog(ctx, identity)
	if err != nil || len(filtered[0].Tools) != 2 {
		t.Fatal("next execution still discovers disabled operation", filtered, err)
	}
	if _, err := store.ConnectorRules(ctx, identity, feishu.Name, map[string]string{"feishu:docs:read": "allow"}); err != nil {
		t.Fatal(err)
	}
	schema := catalog[0].Tools[0].InputSchema.(map[string]any)
	if _, exists := schema["properties"].(map[string]any)["connection_id"]; exists {
		t.Fatal("fixed connection exposed")
	}
	args := map[string]any{"document_id": "doc-one", "reference_scope": map[string]any{"connection_id": "sw-alice", "app_id": "app-origin"}}
	if _, err = d.AdmitAndDispatch(ctx, identity, source, "docs_get", args, sessionmcp.AgentPurpose); err == nil || calls.Load() != 0 {
		t.Fatal("uncommitted capability executed", err)
	}
	if _, err = broker.Authorize(ctx, id, pkg.AuthorizationDigest, "", managedconnectors.Action{Action: "finish", Capabilities: []string{"bot_send", "docs_get"}}); err != nil {
		t.Fatal(err)
	}
	result, err := d.AdmitAndDispatch(ctx, identity, source, "docs_get", args, sessionmcp.AgentPurpose)
	if err != nil || !result.IsError || calls.Load() != 1 {
		t.Fatal(result, err)
	}
	connection, err := config.ReadConnection(ctx, id, feishu.Name)
	if err != nil || connection.Status != "connected" || connection.State["pat"] != "sk-blade-v3-alice" {
		t.Fatal("native error revoked or replaced binding", connection, err)
	}
	if _, _, _, _, err = broker.Routing(ctx, id, false); err != nil {
		t.Fatal(err)
	}
	// A new SW schema is discovered without changing a local package digest or
	// freezing the previous HTTP tool list into a session/catalog file.
	add("docs_search")
	revision.Store(2)
	if _, err = broker.View(ctx, id, ""); err != nil {
		t.Fatal(err)
	}
	catalog, err = d.SearchCatalog(ctx, identity)
	if err != nil || len(catalog[0].Tools) != 4 {
		t.Fatal("new directory schema not refreshed", catalog, err)
	}
	tools, err := broker.Tools(ctx, id)
	if err != nil || !slices.Contains(tools, "docs_search") {
		t.Fatal(tools, err)
	}
	bad := map[string]any{"document_id": "doc-one", "reference_scope": args["reference_scope"], "connection_id": "other"}
	if _, err = d.AdmitAndDispatch(ctx, identity, source, "docs_get", bad, sessionmcp.AgentPurpose); err == nil || calls.Load() != 1 {
		t.Fatal("caller replaced fixed binding", err)
	}
	if _, err = d.AdmitAndDispatch(ctx, sessionmcp.Identity{UserID: "bob", SessionID: "one"}, source, "docs_get", args, sessionmcp.AgentPurpose); err == nil {
		t.Fatal("foreign user admitted")
	}
	t.Run("all rules off reject legacy reply in normal and code mode", func(t *testing.T) {
		view, err := store.ConnectorRules(ctx, identity, feishu.Name, nil)
		if err != nil {
			t.Fatal(err)
		}
		off := map[string]string{}
		for _, g := range view.Groups {
			off[g.ID] = "off"
		}
		if _, err = store.ConnectorRules(ctx, identity, feishu.Name, off); err != nil {
			t.Fatal(err)
		}
		current, err := d.SearchCatalog(ctx, identity)
		if err != nil {
			t.Fatal(err)
		}
		for _, tool := range current[0].Tools {
			if !strings.HasSuffix(tool.Tool, "/"+sessionmcp.ConnectorGuideTool) {
				t.Errorf("all-off still lists business operation: %s", tool.Tool)
			}
		}
		before := calls.Load()
		if _, err = d.Run(ctx, identity, source, "message_reply", args, sessionmcp.AgentPurpose, base); err == nil {
			t.Error("all-off normal call reached legacy reply")
		}
		if _, err = d.RunProgram(ctx, identity, source, "message_reply", args); err == nil {
			t.Error("all-off code-mode call reached legacy reply")
		}
		if calls.Load() != before {
			t.Error("all-off reached external MCP")
		}
	})
	if err = broker.Disconnect(ctx, id); err != nil {
		t.Fatal(err)
	}
	if _, err = d.AdmitAndDispatch(ctx, identity, source, "docs_get", args, sessionmcp.AgentPurpose); err == nil || calls.Load() != 1 {
		t.Fatal("disabled binding reused pooled transport", err)
	}
}

func TestFeishuRuleGroupsKeepIDsAcrossCatalogRefresh(t *testing.T) {
	operations := []managedconnectors.OperationRoute{
		{ToolName: "calendar_delete", Category: "calendar", CategoryName: "日历", Effect: "delete"},
		{ToolName: "im_reactions_create", Category: "im", CategoryName: "消息", Effect: "write"},
		{ToolName: "im_reactions_delete", Category: "im", CategoryName: "消息", Effect: "delete"},
		{ToolName: "im_get", Category: "im", CategoryName: "消息", Effect: "read"},
	}
	groups, err := feishuRuleGroups(operations)
	if err != nil || len(groups) != 6 {
		t.Fatal(groups, err)
	}
	before := map[string]sessionmcp.ConnectorRule{}
	for _, g := range groups {
		before[g.ID] = g
	}
	if g := before["feishu:im:reactions"]; len(g.Tools) != 2 || g.Default != "ask" {
		t.Fatal(g)
	}
	if before["feishu:im:read"].Default != "allow" || before["feishu:calendar:delete"].Default != "ask" {
		t.Fatal(groups)
	}
	slices.Reverse(operations)
	for i := range operations {
		operations[i].CategoryName = "改名后"
	}
	groups, err = feishuRuleGroups(operations)
	if err != nil {
		t.Fatal(err)
	}
	for _, g := range groups {
		if _, ok := before[g.ID]; !ok {
			t.Fatal("display rename changed stable id", g)
		}
	}
}

// D5's live SW catalog classifies modern create as messages/write, whereas
// the owner setting belongs to the stable legacy im/send group.
func TestFeishuMessageSendRulesCoverModernCatalog(t *testing.T) {
	operations := []managedconnectors.OperationRoute{
		{ToolName: "message_send", Category: "messages", CategoryName: "消息与群组", Effect: "send"},
		{ToolName: "message_reply", Category: "messages", CategoryName: "消息与群组", Effect: "send"},
		{ToolName: "im_messages_create", Category: "messages", CategoryName: "消息与群组", Effect: "write"},
		{ToolName: "im_messages_patch", Category: "messages", CategoryName: "消息与群组", Effect: "write"},
	}
	groups, err := feishuRuleGroups(operations)
	if err != nil {
		t.Fatal(err)
	}
	owners := map[string]string{}
	for _, group := range groups {
		for _, tool := range group.Tools {
			owners[tool] = group.ID
		}
	}
	for _, tool := range []string{"message_send", "message_reply", "im_messages_create"} {
		if owners[tool] != "feishu:im:send" {
			t.Errorf("%s group=%s, want stable sending group", tool, owners[tool])
		}
	}
	if owners["im_messages_patch"] != "feishu:messages:write" {
		t.Fatal("message edit must keep its own setting", owners)
	}
}
