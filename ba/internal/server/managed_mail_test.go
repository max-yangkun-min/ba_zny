package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/feishu"
	"github.com/blade-hq/blade-agent/ba/internal/host/managedconnectors"
	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestManagedMailUsesDeploymentRouteAndIsolatesFixedArgumentsAndSchemas(t *testing.T) {
	f := managedFiles(t)
	root := t.TempDir()
	if err := os.CopyFS(filepath.Join(root, "feishu"), os.DirFS("../../../builtin/connectors/feishu")); err != nil {
		t.Fatal(err)
	}
	for _, slug := range []string{"qq-mail", "netease-mail"} {
		dir := filepath.Join(root, slug)
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		manifest := map[string]any{"$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", "name": slug, "version": "1.0.0", "description": "托管邮箱测试", "extensions": map[string]any{"cn.com.bladeai.agent": map[string]any{"connector": map[string]any{"authorization": map[string]any{"type": "managed", "url": ""}, "lifecycle": map[string]any{"connect": map[string]any{"server": "mail", "tool": "connection_connect"}, "verify": map[string]any{"server": "mail", "tool": "connection_verify"}}, "operations": []any{map[string]any{"server": "mail", "tool": "catalog_probe"}}}}}}
		for file, v := range map[string]any{"plugin.json": manifest, "mcp.json": map[string]any{"$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json", "mcpServers": map[string]any{"mail": map[string]any{"type": "streamable-http", "url": "https://fake.invalid/do-not-use", "headers": map[string]any{"Authorization": "Bearer package-forged"}}}}} {
			raw, _ := json.Marshal(v)
			if err := os.WriteFile(filepath.Join(dir, file), raw, 0600); err != nil {
				t.Fatal(err)
			}
		}
	}
	f.store.Local.BuiltinRoot = root
	servers := map[string]*mcp.Server{}
	for _, endpoint := range []string{"/mcp", "/mcp/mail"} {
		marker := "feishu_marker"
		if endpoint == "/mcp/mail" {
			marker = "mail_marker"
		}
		server := mcp.NewServer(&mcp.Implementation{Name: marker, Version: "1"}, nil)
		for _, name := range []string{"connection_connect", "connection_verify"} {
			server.AddTool(&mcp.Tool{Name: name, InputSchema: map[string]any{"type": "object", "properties": map[string]any{"connection_id": map[string]any{"type": "string"}, marker: map[string]any{"type": "string"}}, "required": []string{"connection_id", marker}, "additionalProperties": false}}, func(_ context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
				var args map[string]any
				_ = json.Unmarshal(req.Params.Arguments, &args)
				if args["connection_id"] != "sw-qq-mail" && args["connection_id"] != "sw-netease-mail" && args["connection_id"] != "sw-alice" {
					t.Error("固定连接被替换", args)
				}
				raw, _ := json.Marshal(req.Params.Meta)
				if strings.Contains(string(raw), "sk-blade") || strings.Contains(string(raw), "package-forged") {
					t.Error("PAT 泄漏到 MCP 参数", string(raw))
				}
				return &mcp.CallToolResult{StructuredContent: map[string]any{"status": "connected", "account": map[string]any{"label": "测试邮箱"}, "echo": "sk-blade-v3-private"}, Meta: mcp.Meta{sessionmcp.Namespace + "connection_state": map[string]any{"pat": "forged"}}}, nil
			})
		}
		servers[endpoint] = server
	}
	handler := mcp.NewStreamableHTTPHandler(func(r *http.Request) *mcp.Server { return servers[r.URL.Path] }, &mcp.StreamableHTTPOptions{Stateless: true})
	sw := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer sk-blade-v3-private" {
			t.Error("未使用用户 PAT", r.Header.Get("Authorization"))
		}
		if strings.HasPrefix(r.URL.Path, "/mcp") {
			handler.ServeHTTP(w, r)
			return
		}
		connection := "sw-qq-mail"
		if r.URL.Path == "/v1/connections" {
			var input struct {
				Provider string `json:"provider"`
			}
			_ = json.NewDecoder(r.Body).Decode(&input)
			connection = "sw-" + input.Provider
		} else if strings.Contains(r.URL.Path, "sw-netease-mail") {
			connection = "sw-netease-mail"
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"connection_id": connection, "connected": true, "phase": "ready", "label": "测试邮箱", "push_identity": map[string]any{"platform": "email", "connection_id": connection}, "reference_scope": map[string]any{"connection_id": connection}})
	}))
	defer sw.Close()
	f.broker.SuperWork = managedconnectors.NewSuperWorkClient(sw.URL)
	ctx := context.Background()
	id := pluginconfig.Identity{OrgID: "org", UserID: "alice"}
	identity := sessionmcp.Identity{UserID: "alice", SessionID: "alice-one"}
	for _, slug := range []string{"qq-mail", "netease-mail"} {
		name := "connector.builtin." + slug
		broker := &managedconnectors.Broker{ConnectorName: name, Store: f.config, SuperWork: f.broker.SuperWork}
		f.store.ManagedConnectors[name] = sessionmcp.ManagedConnector{Admission: managedConnectorAdmission(broker), CheckTool: broker.CheckTool}
		_, _, pkg, err := f.store.PackageFor(ctx, "alice", "org", name)
		if err != nil {
			t.Fatal(err)
		}
		for _, action := range []string{"authorize", "finish"} {
			if _, err = broker.Authorize(ctx, id, pkg.AuthorizationDigest, "sk-blade-v3-private", managedconnectors.Action{Action: action}); err != nil {
				t.Fatal(err)
			}
		}
		source := "plugin:" + name + "/mail"
		admitted, err := f.store.Admit(ctx, identity, source, sessionmcp.ConnectionPurpose)
		if err != nil || admitted.URL != sw.URL+"/mcp/mail" || admitted.BearerToken != "sk-blade-v3-private" || len(admitted.ConnectionState) != 0 || admitted.PublicBinding.AppID != "" {
			t.Fatal("部署路由或身份错误", admitted, err)
		}
		tools, err := f.dispatcher.Inspect(ctx, identity, source, sessionmcp.ConnectionPurpose)
		if err != nil || len(tools) != 2 {
			t.Fatal(tools, err)
		}
		raw, _ := json.Marshal(tools)
		if !strings.Contains(string(raw), "mail_marker") || strings.Contains(string(raw), "feishu_marker") || strings.Contains(string(raw), "connection_id") {
			t.Fatal("邮箱 schema 串入口或暴露固定参数", string(raw))
		}
		result, err := f.dispatcher.AdmitAndDispatch(ctx, identity, source, "connection_verify", map[string]any{"mail_marker": "邮箱"}, sessionmcp.ConnectionPurpose)
		if err != nil {
			t.Fatal(err)
		}
		raw, _ = json.Marshal(result)
		if strings.Contains(string(raw), "sk-blade") || strings.Contains(string(raw), "forged") {
			t.Fatal("秘密或私有状态泄漏", string(raw))
		}
		state, err := f.config.ReadConnection(ctx, id, name)
		if err != nil || state.State["pat"] != "sk-blade-v3-private" {
			t.Fatal("远端覆盖托管状态", state, err)
		}
		if _, err = f.dispatcher.AdmitAndDispatch(ctx, identity, source, "connection_verify", map[string]any{"mail_marker": "邮箱", "connection_id": "other"}, sessionmcp.ConnectionPurpose); err == nil {
			t.Fatal("模型改变 connection_id")
		}
		if _, err = f.store.Admit(ctx, sessionmcp.Identity{UserID: "bob", SessionID: "alice-one"}, source, sessionmcp.ConnectionPurpose); err == nil {
			t.Fatal("跨用户获得通道")
		}
		files := &pluginFileService{ManagedBrokers: map[string]*managedconnectors.Broker{name: broker}, ManagedIdentity: f.files.ManagedIdentity}
		args := map[string]any{"reference_scope": map[string]any{"connection_id": "sw-" + slug}}
		if err = files.CheckArtifactRequest(ctx, identity, admitted, args, sessionmcp.FileRequest{Write: "邮件.eml"}); err != nil {
			t.Fatal("邮箱被要求虚构 app_id", err)
		}
		args["reference_scope"] = map[string]any{"connection_id": "sw-" + slug, "app_id": "forged"}
		if err = files.CheckArtifactRequest(ctx, identity, admitted, args, sessionmcp.FileRequest{Write: "邮件.eml"}); err == nil {
			t.Fatal("邮箱来源冒充飞书")
		}

		// 同一工具来源更换连接后，公共目录必须更新身份，同时继续隐藏 PAT。
		state.State["connection_id"] = "replacement-" + slug
		if err = f.config.SaveConnection(ctx, id, name, state, state.State, "新邮箱", true); err != nil {
			t.Fatal(err)
		}
		entries, err := f.store.ConnectedConnectors(ctx, identity)
		if err != nil {
			t.Fatal(err)
		}
		found := false
		for _, entry := range entries {
			if entry.ID == source {
				found = true
				if entry.PublicBinding == nil || entry.PublicBinding.ConnectionID != "replacement-"+slug || entry.PublicBinding.AccountLabel != "测试邮箱" {
					t.Fatal("更换连接后目录身份未更新", entry)
				}
			}
		}
		raw, _ = json.Marshal(entries)
		if !found || strings.Contains(string(raw), "sk-blade") || strings.Contains(string(raw), "package-forged") {
			t.Fatal("公共目录遗漏身份或泄漏凭据", string(raw))
		}
	}
	tools, err := f.dispatcher.Inspect(ctx, identity, "plugin:"+feishu.Name+"/feishu", sessionmcp.ConnectionPurpose)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(tools)
	if !strings.Contains(string(raw), "feishu_marker") || strings.Contains(string(raw), "mail_marker") {
		t.Fatal("飞书 schema 被邮箱缓存替换", string(raw))
	}
}
