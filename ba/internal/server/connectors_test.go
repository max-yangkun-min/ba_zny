package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	_ "modernc.org/sqlite"
)

func TestSandboxConnectorsWithoutHub(t *testing.T) {
	ctx := context.Background()
	base := t.TempDir()
	fixture := "../../../tests/fixtures/connectors/erpnext"
	db, err := sql.Open("sqlite", filepath.Join(base, "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	for _, query := range []string{
		`CREATE TABLE users(id TEXT,org_id TEXT)`,
		`CREATE TABLE sessions(id TEXT,user_id TEXT,plugin_selection TEXT)`,
		`CREATE TABLE plugin_installation(org_id TEXT,owner_id TEXT,plugin_id TEXT,digest TEXT,package_root TEXT)`,
		`CREATE TABLE plugin_configuration(org_id TEXT,owner_id TEXT,plugin_id TEXT,scope TEXT,ciphertext TEXT,revision BIGINT,status TEXT,PRIMARY KEY(org_id,owner_id,plugin_id,scope))`,
		sessionmcp.ConnectorRulesSchema,
		`CREATE TABLE connector_connection(owner_id TEXT,connector_id TEXT,org_id TEXT,package_digest TEXT,config_revision BIGINT,revision BIGINT,status TEXT,state_ciphertext TEXT,account_label TEXT,verified_at TEXT,PRIMARY KEY(owner_id,connector_id))`,
		`INSERT INTO users VALUES('alice','company'),('bob','company')`,
		`INSERT INTO sessions VALUES('one','alice','[]'),('two','alice','[]'),('foreign','bob','[]')`,
	} {
		if _, err := db.Exec(query); err != nil {
			t.Fatal(err)
		}
	}
	config, err := pluginconfig.New(ctx, db, filepath.Join(base, "secrets"), filepath.Join(base, "control"))
	if err != nil {
		t.Fatal(err)
	}
	home := filepath.Join(base, "users/alice")
	if err := os.CopyFS(filepath.Join(home, ".blade/connectors/erpnext"), os.DirFS(fixture)); err != nil {
		t.Fatal(err)
	}
	personalManifest := filepath.Join(home, ".blade/connectors/erpnext/plugin.json")
	personalRaw, _ := os.ReadFile(personalManifest)
	var personalPackage map[string]any
	if err := json.Unmarshal(personalRaw, &personalPackage); err != nil {
		t.Fatal(err)
	}
	personalExtension := personalPackage["extensions"].(map[string]any)["cn.com.bladeai.agent"].(map[string]any)
	personalExtension["icon"] = "icon.png"
	if err := os.WriteFile(filepath.Join(home, ".blade/connectors/erpnext/guide.json"), []byte(`{"questions":[{"id":"response","title":"响应程度","default":"active","options":[{"value":"active","label":"积极"}]}]}`), 0600); err != nil {
		t.Fatal(err)
	}
	personalExtension["connector"].(map[string]any)["guide"] = "CONNECTOR.md"
	personalExtension["connector"].(map[string]any)["rules"] = []any{map[string]any{"id": "read", "label": "查看采购", "default": "allow", "tools": []string{"purchase_orders_list"}}, map[string]any{"id": "write", "label": "创建待办", "default": "allow", "tools": []string{"todo_create"}}}
	if err := os.WriteFile(filepath.Join(home, ".blade/connectors/erpnext/CONNECTOR.md"), []byte("---\nname: erp\ndescription: 采购说明\n---\n\n## 使用说明\n设置采购偏好。\n"), 0600); err != nil {
		t.Fatal(err)
	}
	iconRaw, err := os.ReadFile("../../../builtin/connectors/github/icon.png")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".blade/connectors/erpnext/icon.png"), iconRaw, 0600); err != nil {
		t.Fatal(err)
	}
	personalExtension["mentions"] = map[string]string{"server": "erp", "tool": "purchase_orders_list"}
	personalExtension["context"] = map[string]string{"server": "erp", "tool": "purchase_orders_list"}
	personalRaw, _ = json.Marshal(personalPackage)
	if err := os.WriteFile(personalManifest, personalRaw, 0600); err != nil {
		t.Fatal(err)
	}
	builtin := filepath.Join(base, "builtin")
	if err := os.CopyFS(filepath.Join(builtin, "erpnext"), os.DirFS(fixture)); err != nil {
		t.Fatal(err)
	}
	var sourceScans atomic.Int32
	store := &sessionmcp.Store{DB: db, Workspace: base, Config: pluginConfigurationProvider{config}, Connections: config,
		Local: &sessionmcp.LocalConnectors{BuiltinRoot: builtin, CacheRoot: filepath.Join(base, "cache"), UserHome: func(_ context.Context, user string) (string, error) {
			sourceScans.Add(1)
			return filepath.Join(base, "users", user), nil
		}},
	}
	connections := 0
	logouts := 0
	dispatcher := sessionmcp.NewDispatcher(store, func(ctx context.Context, id sessionmcp.Identity, admitted sessionmcp.Admission) (*mcp.ClientSession, error) {
		connections++
		if strings.HasPrefix(admitted.Revision, "catalog:") && (len(admitted.Credentials) != 0 || len(admitted.Environment) != 0 || len(admitted.ConnectionState) != 0) {
			t.Error("catalog discovery consumed account credentials or connection state")
		}
		server := mcp.NewServer(&mcp.Implementation{Name: "ERP", Version: "1"}, nil)
		for _, name := range []string{"connection_connect", "connection_verify", "connection_disconnect", "purchase_orders_list", "todo_create", "__blade_connect", "__blade_verify"} {
			server.AddTool(&mcp.Tool{Name: name, InputSchema: map[string]any{"type": "object"}}, func(_ context.Context, request *mcp.CallToolRequest) (*mcp.CallToolResult, error) {

				credentials := request.Params.Meta[sessionmcp.Namespace+"credentials"].(map[string]any)
				if admitted.Plugin != "connector.personal.public" && admitted.Server != "remote" && credentials["password"] != "private-test-value" || request.Params.Meta[sessionmcp.Namespace+"user"] != "alice" {
					t.Error("wrong credential owner")
				}
				if request.Params.Name == "connection_disconnect" {
					logouts++
				}
				if request.Params.Name == "purchase_orders_list" {
					state := request.Params.Meta[sessionmcp.Namespace+"connection_state"].(map[string]any)
					if admitted.Plugin != "connector.personal.public" && state["cookie"] != "sid=private-cookie" {
						t.Error("connection not reused")
					}
					calls, _ := state["calls"].(float64)
					return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: "PO-1"}}, Meta: mcp.Meta{sessionmcp.Namespace + "connection_state": map[string]any{"cookie": "sid=private-cookie", "calls": calls + 1}}}, nil
				}
				return &mcp.CallToolResult{StructuredContent: map[string]any{"status": "connected", "account": map[string]any{"label": "Alice/private-cookie"}}, Meta: mcp.Meta{sessionmcp.Namespace + "connection_state": map[string]any{"cookie": "sid=private-cookie"}}}, nil
			})
		}
		left, right := mcp.NewInMemoryTransports()
		session, err := server.Connect(context.Background(), left, nil)
		if err != nil {
			return nil, err
		}
		t.Cleanup(func() { session.Close() })
		return mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil).Connect(ctx, right, nil)
	})
	t.Cleanup(func() { dispatcher.Close() })
	warmups := 0
	python := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/internal/plugin-config/runtime" {
			t.Error("unexpected catalog/Hub lookup", r.URL.Path)
		}
		warmups++
		w.WriteHeader(200)
	}))
	t.Cleanup(python.Close)
	h := &connectorHandler{store: store, dispatcher: dispatcher, config: &pluginConfigHandler{store: config, database: db, python: python.URL, identity: func(context.Context, *http.Request) (string, *bladeauth.Claims, error) { return "alice", nil, nil }}}
	call := func(method, url, name, session, body string, status int) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(method, url, strings.NewReader(body))
		r.SetPathValue("name", name)
		r.SetPathValue("session_id", session)
		response := httptest.NewRecorder()
		h.ServeHTTP(response, r)
		if response.Code != status {
			t.Fatalf("%s %s status=%d body=%s", method, url, response.Code, response.Body.String())
		}
		if strings.Contains(response.Body.String(), "private-test-value") || strings.Contains(response.Body.String(), "private-cookie") {
			t.Fatal("private state leaked")
		}
		return response
	}
	stage := filepath.Join(home, ".blade/connectors/.save-test1234")
	if err := os.CopyFS(stage, os.DirFS(fixture)); err != nil {
		t.Fatal(err)
	}
	call("POST", connectorPackageValidationPath, "", "", `{"directory":".save-test1234","name":"erpnext"}`, 200)
	if err := os.WriteFile(filepath.Join(stage, "mcp.json"), []byte(`{"$schema":"https://agent-plugins.org/schemas/1.0.0/mcp.schema.json","mcpServers":{"erp":{"type":"stdio"}}}`), 0600); err != nil {
		t.Fatal(err)
	}
	call("POST", connectorPackageValidationPath, "", "", `{"directory":".save-test1234","name":"erpnext"}`, 422)
	call("POST", connectorPackageValidationPath, "", "", `{"directory":"../../another-user","name":"erpnext"}`, 422)

	name := "connector.personal.erpnext"
	listing := call("GET", "/api/connectors", "", "", "", 200)
	var catalog struct {
		Connectors []struct{ Name, Source, Icon string }
	}
	if err := json.Unmarshal(listing.Body.Bytes(), &catalog); err != nil || len(catalog.Connectors) != 2 {
		t.Fatal("catalog", listing.Body.String(), err)
	}
	for _, item := range catalog.Connectors {
		if item.Name == name && !strings.HasPrefix(item.Icon, "data:image/png;base64,") {
			t.Fatal("connector catalog lost package icon")
		}
	}
	if connections != 0 || warmups != 0 {
		t.Fatal("listing started execution")
	}
	call("POST", "/activation", name, "one", `{"active":true}`, 409)
	if entries, err := store.ConnectedConnectors(ctx, sessionmcp.Identity{UserID: "alice", SessionID: "one"}); err != nil || len(entries) != 0 {
		t.Fatal("unconnected connector visible", entries, err)
	}
	call("PUT", "/connection", name, "", `{"set":[{"path":"/base_url","value":"https://erp.example"},{"path":"/username","value":"alice"},{"path":"/password","value":"private-test-value"}],"remove":[]}`, 200)
	rulesResponse := call("PUT", "/rules", name, "", `{"set":{"write":"off"}}`, 200)
	if !strings.Contains(rulesResponse.Body.String(), `"current":"off"`) {
		t.Fatal("rule write missing", rulesResponse.Body.String())
	}
	if _, err := dispatcher.RunProgram(ctx, sessionmcp.Identity{UserID: "alice", SessionID: "one"}, "plugin:"+name+"/erp", "todo_create", map[string]any{}); err == nil || !strings.Contains(err.Error(), "用户已") {
		t.Fatal("code-mode ignored off", err)
	}
	call("PUT", "/rules", name, "", `{"set":{"write":"allow"}}`, 200)
	call("GET", "/rules", name, "", "", 200)
	// A cached Context catalog must not perform another full source resolution
	// merely to append the guide. One source scan verifies current mutable bytes;
	// CatalogPurpose and connectedCatalog share that immutable snapshot.
	beforeScans := sourceScans.Load()
	if _, _, err := store.CachedTools(ctx, sessionmcp.Identity{UserID: "alice", SessionID: "one"}, "plugin:"+name+"/erp"); err != nil {
		t.Fatal(err)
	}
	if got := sourceScans.Load() - beforeScans; got != 1 {
		t.Fatalf("guide cache added source rescans: got %d, want 1 current-byte check", got)
	}
	beforeGuide := connections
	guideResponse := call("GET", "/guide", name, "", "", 200)
	if !strings.Contains(guideResponse.Body.String(), "设置采购偏好") || !strings.Contains(guideResponse.Body.String(), `"questionnaire":`) || connections != beforeGuide {
		t.Fatal("guide required MCP or lost section", guideResponse.Body.String())
	}
	guideResult, guideErr := dispatcher.Run(ctx, sessionmcp.Identity{UserID: "alice", SessionID: "one"}, "plugin:"+name+"/erp", sessionmcp.ConnectorGuideTool, map[string]any{}, sessionmcp.AgentPurpose, base)
	if guideErr != nil || !strings.Contains(guideResult.Output, "采购说明") || connections != beforeGuide {
		t.Fatal("guide did not use host resource", guideResult, guideErr)
	}
	if _, err := store.ReadConnectorGuide(ctx, sessionmcp.Identity{UserID: "bob", SessionID: "user:bob"}, name); err == nil {
		t.Fatal("cross-owner guide read")
	}
	for _, session := range []string{"one", "two"} {
		var selection string
		if err := db.QueryRow(`SELECT plugin_selection FROM sessions WHERE id=?`, session).Scan(&selection); err != nil || selection != "[]" {
			t.Fatal("new conversation must have no selection", selection, err)
		}
		entries, err := store.ConnectedConnectors(ctx, sessionmcp.Identity{UserID: "alice", SessionID: session})
		if err != nil || len(entries) != 1 || entries[0].ID != "plugin:"+name+"/erp" || entries[0].Entities {
			t.Fatal("connected context", entries, err)
		}
		rawEntry, _ := json.Marshal(entries[0])
		if !strings.Contains(string(rawEntry), `"rules":`) || !strings.Contains(string(rawEntry), `"value":"allow"`) {
			t.Fatalf("connected Context omitted current allow settings: %s", rawEntry)
		}
		before := connections
		catalog, err := dispatcher.SearchCatalog(ctx, sessionmcp.Identity{UserID: "alice", SessionID: session})
		if err != nil || len(catalog) != 1 || len(catalog[0].Tools) != 3 || connections != before {
			t.Fatalf("lazy search must use cached business tools without starting stdio: %+v %v", catalog, err)
		}
		for _, tool := range catalog[0].Tools {
			if strings.Contains(tool.Tool, "connection_") {
				t.Fatal("lifecycle tool leaked into lazy catalog")
			}
		}
		result, err := dispatcher.AdmitAndDispatch(ctx, sessionmcp.Identity{UserID: "alice", SessionID: session}, "plugin:"+name+"/erp", "purchase_orders_list", map[string]any{}, sessionmcp.AgentPurpose)
		if err != nil || result == nil {
			t.Fatal("cross-conversation use", result, err)
		}
	}
	// Even an accidentally registered personal stdio source cannot receive
	// managed credentials or lose its ordinary private connection state.
	store.ManagedConnectors = map[string]sessionmcp.ManagedConnector{name: {Admission: func(_ context.Context, _ pluginconfig.Identity, a sessionmcp.Admission, _ sessionmcp.Purpose) (sessionmcp.Admission, error) {
		t.Fatal("个人连接器获得托管通道")
		return a, nil
	}}}
	personalAdmitted, err := store.Admit(ctx, sessionmcp.Identity{UserID: "alice", SessionID: "two"}, "plugin:"+name+"/erp", sessionmcp.AgentPurpose)
	if err != nil || personalAdmitted.BearerToken != "" || len(personalAdmitted.ConnectionState) == 0 {
		t.Fatal("个人连接器原有状态丢失", personalAdmitted, err)
	}
	store.ManagedConnectors = nil
	// Two conversations must both return successful results and carry the
	// latest state into the following call, rather than losing one to revision CAS.
	var wg sync.WaitGroup
	failures := make(chan error, 2)
	for _, session := range []string{"one", "two"} {
		wg.Add(1)
		go func(session string) {
			defer wg.Done()
			result, err := dispatcher.AdmitAndDispatch(ctx, sessionmcp.Identity{UserID: "alice", SessionID: session}, "plugin:"+name+"/erp", "purchase_orders_list", map[string]any{}, sessionmcp.AgentPurpose)
			if err != nil || result == nil {
				failures <- fmt.Errorf("parallel dispatch: %v", err)
			}
		}(session)
	}
	wg.Wait()
	close(failures)
	for err := range failures {
		t.Error(err)
	}
	stored, err := config.ReadConnection(ctx, pluginconfig.Identity{OrgID: "company", UserID: "alice"}, name)
	if err != nil || stored.State["calls"] != float64(4) {
		t.Fatalf("lost parallel result/state: %+v %v", stored, err)
	}
	admitted, err := store.Admit(ctx, sessionmcp.Identity{UserID: "alice", SessionID: "one"}, "plugin:"+name+"/erp", sessionmcp.AgentPurpose)
	if err != nil {
		t.Fatal(err)
	}
	canceled, cancelResult := context.WithCancel(ctx)
	cancelResult()
	completed := &mcp.CallToolResult{Meta: mcp.Meta{sessionmcp.Namespace + "connection_state": map[string]any{"cookie": "sid=private-cookie", "calls": float64(4), "completed_after_cancel": true}}}
	if err := store.RecordConnectionResult(canceled, sessionmcp.Identity{UserID: "alice", SessionID: "one"}, admitted, sessionmcp.AgentPurpose, completed); err != nil {
		t.Fatal("obtained result lost after cancellation", err)
	}
	savedAfterCancel, err := config.ReadConnection(ctx, pluginconfig.Identity{OrgID: "company", UserID: "alice"}, name)
	if err != nil || savedAfterCancel.State["completed_after_cancel"] != true {
		t.Fatal("completion state not persisted", err)
	}

	// Ordinary plugin configuration must survive a mistaken connector disconnect.
	if _, err := db.Exec(`INSERT INTO plugin_configuration VALUES('company','alice','salesforce','personal','opaque',1,'ready')`); err != nil {
		t.Fatal(err)
	}
	call("DELETE", "/connection", "salesforce", "", "", 422)
	var retained int
	if err := db.QueryRow(`SELECT COUNT(*) FROM plugin_configuration WHERE plugin_id='salesforce'`).Scan(&retained); err != nil || retained != 1 {
		t.Fatal("ordinary plugin credentials erased", err)
	}
	call("GET", "/api/connectors?session_id=foreign", "", "", "", 403)
	call("POST", "/activation", name, "foreign", `{"active":false}`, 403)
	call("POST", "/activation", name, "foreign", `{"active":true}`, 403)
	if entries, err := store.ConnectedConnectors(ctx, sessionmcp.Identity{UserID: "bob", SessionID: "foreign"}); err != nil || len(entries) != 0 {
		t.Fatal("another user's connection visible", entries, err)
	}
	if _, err := store.ConnectedConnectors(ctx, sessionmcp.Identity{UserID: "bob", SessionID: "one"}); err == nil {
		t.Fatal("foreign conversation accepted")
	}
	call("POST", "/activation", name, "one", `{"active":true}`, 200)
	if entries, err := store.ConnectedConnectors(ctx, sessionmcp.Identity{UserID: "alice", SessionID: "one"}); err != nil || len(entries) != 1 || !entries[0].Entities {
		t.Fatal("selected connector entity declaration lost", entries, err)
	}
	call("POST", "/activation", name, "one", `{"active":false}`, 200)
	if _, err := store.Admit(ctx, sessionmcp.Identity{UserID: "alice", SessionID: "one"}, "plugin:"+name+"/erp", sessionmcp.AgentPurpose); err != nil {
		t.Fatal("connected connector required selection", err)
	}
	// A saved configuration revision invalidates the account connection even
	// when the package and cached tool schemas are unchanged.
	if _, err := db.Exec(`UPDATE plugin_configuration SET revision=revision+1 WHERE owner_id='alice' AND plugin_id=?`, name); err != nil {
		t.Fatal(err)
	}
	if entries, err := store.ConnectedConnectors(ctx, sessionmcp.Identity{UserID: "alice", SessionID: "two"}); err != nil || len(entries) != 0 {
		t.Fatal("changed config remained in context", entries, err)
	}
	if _, err := store.Admit(ctx, sessionmcp.Identity{UserID: "alice", SessionID: "two"}, "plugin:"+name+"/erp", sessionmcp.AgentPurpose); err == nil {
		t.Fatal("changed config admitted")
	}
	if _, err := db.Exec(`UPDATE plugin_configuration SET revision=revision-1 WHERE owner_id='alice' AND plugin_id=?`, name); err != nil {
		t.Fatal(err)
	}
	// Simulate a connection created before authorization and code digests split.
	_, originalDigest, _, err := store.PackageFor(ctx, "alice", "company", name)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`UPDATE connector_connection SET package_digest=? WHERE owner_id='alice' AND connector_id=?`, originalDigest, name); err != nil {
		t.Fatal(err)
	}
	// Code changes preserve the private session, including an obtained result
	// from the previous executable snapshot. Tools still use the new snapshot.
	beforeEdit, err := store.Admit(ctx, sessionmcp.Identity{UserID: "alice", SessionID: "two"}, "plugin:"+name+"/erp", sessionmcp.AgentPurpose)
	if err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(home, ".blade/connectors/erpnext/server.py")
	data, _ := os.ReadFile(file)
	if err := os.WriteFile(file, append(data, '\n'), 0600); err != nil {
		t.Fatal(err)
	}
	completed = &mcp.CallToolResult{Meta: mcp.Meta{sessionmcp.Namespace + "connection_state": map[string]any{"cookie": "sid=private-cookie", "calls": float64(4)}}}
	if err := store.RecordConnectionResult(ctx, sessionmcp.Identity{UserID: "alice", SessionID: "two"}, beforeEdit, sessionmcp.AgentPurpose, completed); err != nil {
		t.Fatal("code edit discarded session state", err)
	}
	view := call("GET", "/connection", name, "", "", 200)
	if !strings.Contains(view.Body.String(), `"status":"connected"`) {
		t.Fatal("code edit disconnected account", view.Body.String())
	}
	listing = call("GET", "/api/connectors", "", "", "", 200)
	if !strings.Contains(listing.Body.String(), `"status":"connected"`) {
		t.Fatal("list disconnected account", listing.Body.String())
	}
	fresh, err := store.Admit(ctx, sessionmcp.Identity{UserID: "alice", SessionID: "two"}, "plugin:"+name+"/erp", sessionmcp.AgentPurpose)
	if err != nil || fresh.Digest == beforeEdit.Digest || fresh.ConnectionState["cookie"] != "sid=private-cookie" {
		t.Fatal("new code did not reuse session", fresh, err)
	}
	if entries, err := store.ConnectedConnectors(ctx, sessionmcp.Identity{UserID: "alice", SessionID: "two"}); err != nil || len(entries) != 1 {
		t.Fatal("code edit removed context", entries, err)
	}
	catalogAfterEdit, err := dispatcher.SearchCatalog(ctx, sessionmcp.Identity{UserID: "alice", SessionID: "two"})
	if err != nil || len(catalogAfterEdit) != 1 || len(catalogAfterEdit[0].Tools) != 3 {
		t.Fatal("code edit lost tool catalog", catalogAfterEdit, err)
	}
	beforeSearch := connections
	if _, err := dispatcher.SearchCatalog(ctx, sessionmcp.Identity{UserID: "alice", SessionID: "two"}); err != nil || connections != beforeSearch {
		t.Fatal("repeated search restarted stdio", err)
	}
	if _, err := db.Exec(`INSERT INTO sessions VALUES('after-edit','alice','[]')`); err != nil {
		t.Fatal(err)
	}
	if _, err := dispatcher.AdmitAndDispatch(ctx, sessionmcp.Identity{UserID: "alice", SessionID: "after-edit"}, "plugin:"+name+"/erp", "purchase_orders_list", map[string]any{}, sessionmcp.AgentPurpose); err != nil {
		t.Fatal("code edit broke business call", err)
	}
	call("POST", "/activation", name, "one", `{"active":true}`, 200)
	// A package-level authorization contract change still requires login.
	schemaPath := filepath.Join(home, ".blade/connectors/erpnext/config.schema.json")
	schema, _ := os.ReadFile(schemaPath)
	if err := os.WriteFile(schemaPath, []byte(strings.Replace(string(schema), `"minLength": 1`, `"minLength": 2`, 1)), 0600); err != nil {
		t.Fatal(err)
	}
	view = call("GET", "/connection", name, "", "", 200)
	if !strings.Contains(view.Body.String(), `"status":"disconnected"`) {
		t.Fatal("changed auth contract retained connection")
	}
	if _, err := store.Admit(ctx, sessionmcp.Identity{UserID: "alice", SessionID: "two"}, "plugin:"+name+"/erp", sessionmcp.AgentPurpose); err == nil {
		t.Fatal("changed auth contract admitted")
	}
	completed = &mcp.CallToolResult{Meta: mcp.Meta{sessionmcp.Namespace + "connection_state": map[string]any{"cookie": "sid=old-cookie"}}}
	if err := store.RecordConnectionResult(ctx, sessionmcp.Identity{UserID: "alice", SessionID: "two"}, fresh, sessionmcp.AgentPurpose, completed); err == nil {
		t.Fatal("old auth result accepted")
	}
	if err := os.WriteFile(schemaPath, schema, 0600); err != nil {
		t.Fatal(err)
	}
	if warmups != 0 {
		t.Fatal("unexpected runtime preparation", warmups)
	}
	call("PUT", "/connection", name, "", `{"set":[],"remove":[]}`, 200)
	cleared := call("DELETE", "/connection", name, "", "", 200)
	call("GET", "/guide", name, "", "", 200)
	if _, err := dispatcher.Run(ctx, sessionmcp.Identity{UserID: "alice", SessionID: "one"}, "plugin:"+name+"/erp", sessionmcp.ConnectorGuideTool, map[string]any{}, sessionmcp.AgentPurpose, base); err == nil {
		t.Fatal("cached guide still readable after disconnect")
	}
	if logouts != 1 || !strings.Contains(cleared.Body.String(), `"status":"disconnected"`) {
		t.Fatal("logout did not preserve local revocation", logouts)
	}
	if _, err := store.Admit(ctx, sessionmcp.Identity{UserID: "alice", SessionID: "one"}, "plugin:"+name+"/erp", sessionmcp.AgentPurpose); err == nil {
		t.Fatal("disconnected connector admitted")
	}
	if _, _, err := store.CachedTools(ctx, sessionmcp.Identity{UserID: "alice", SessionID: "one"}, "plugin:"+name+"/erp"); err == nil {
		t.Fatal("disconnected connector catalog admitted")
	}
	// Public packages may omit config entirely or explicitly declare no fields.
	publicRoot := filepath.Join(home, ".blade/connectors/public")
	if err := os.CopyFS(publicRoot, os.DirFS(fixture)); err != nil {
		t.Fatal(err)
	}
	manifestPath := filepath.Join(publicRoot, "plugin.json")
	raw, _ := os.ReadFile(manifestPath)
	var manifest map[string]any
	if err := json.Unmarshal(raw, &manifest); err != nil {
		t.Fatal(err)
	}
	manifest["name"] = "public"
	extension := manifest["extensions"].(map[string]any)["cn.com.bladeai.agent"].(map[string]any)
	delete(extension, "config")
	raw, _ = json.Marshal(manifest)
	if err := os.WriteFile(manifestPath, raw, 0600); err != nil {
		t.Fatal(err)
	}
	publicName := "connector.personal.public"
	call("GET", "/connection", publicName, "", "", 200)
	call("PUT", "/connection", publicName, "", `{"set":[],"remove":[]}`, 200)
	var label string
	if err := db.QueryRow(`SELECT account_label FROM connector_connection WHERE owner_id='alice' AND connector_id=?`, publicName).Scan(&label); err != nil || strings.Contains(label, "private-cookie") {
		t.Fatal("new state secret persisted in account label", err)
	}
	// Package availability is irrelevant to explicit local revocation.
	removed := filepath.Join(home, "removed-public")
	if err := os.Rename(publicRoot, removed); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`UPDATE sessions SET plugin_selection='["connector.personal.public"]' WHERE id='one'`); err != nil {
		t.Fatal(err)
	}
	missing := call("GET", "/api/connectors?session_id=one", "", "", "", 200)
	if !strings.Contains(missing.Body.String(), `"available":false`) {
		t.Fatal("deleted selected connector not removable", missing.Body.String())
	}
	call("POST", "/activation", publicName, "one", `{"active":false}`, 200)

	call("DELETE", "/connection", publicName, "", "", 200)
	if err := os.Rename(removed, publicRoot); err != nil {
		t.Fatal(err)
	}
	view = call("GET", "/connection", publicName, "", "", 200)
	if !strings.Contains(view.Body.String(), `"status":"disconnected"`) {
		t.Fatal("restoring deleted package restored revoked connection")
	}
	call("POST", "/verify", publicName, "", "", 200)
	call("POST", "/activation", publicName, "one", `{"active":true}`, 200)
	if _, err := store.Admit(ctx, sessionmcp.Identity{UserID: "alice", SessionID: "one"}, "plugin:"+publicName+"/erp", sessionmcp.AgentPurpose); err != nil {
		t.Fatal("configless connector unusable", err)
	}
	extension["config"] = map[string]any{"schema": "config.schema.json", "fields": map[string]any{}}
	raw, _ = json.Marshal(manifest)
	if err := os.WriteFile(manifestPath, raw, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(publicRoot, "config.schema.json"), []byte(`{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{}}`), 0600); err != nil {
		t.Fatal(err)
	}
	call("PUT", "/connection", publicName, "", `{"set":[],"remove":[]}`, 200)
	var count int
	if err := db.QueryRow(`SELECT COUNT(*) FROM plugin_installation`).Scan(&count); err != nil || count != 0 {
		t.Fatal("local connector registered as Hub installation", count, err)
	}
	longSlug := strings.Repeat("a", 64)
	longRoot := filepath.Join(home, ".blade/connectors", longSlug)
	if err := os.CopyFS(longRoot, os.DirFS(publicRoot)); err != nil {
		t.Fatal(err)
	}
	manifest["name"] = longSlug
	raw, _ = json.Marshal(manifest)
	if err := os.WriteFile(filepath.Join(longRoot, "plugin.json"), raw, 0600); err != nil {
		t.Fatal(err)
	}
	if err := dispatcher.PreparePluginCatalog(ctx, sessionmcp.Identity{UserID: "alice"}, "connector.personal."+longSlug); err != nil {
		t.Fatal("long slug failed preparation", err)
	}

	manifest["name"] = "public"
	// Browser authentication must reject foreign/missing sessions before
	// revoking a connection or preparing any runtime.
	// A fresh login session has no chat connector selection: connecting must
	// not depend on activation, and must not implicitly activate business tools.
	if _, err := db.Exec(`UPDATE sessions SET plugin_selection='[]' WHERE id='one'`); err != nil {
		t.Fatal(err)
	}
	extension["connector"].(map[string]any)["authorization"] = map[string]any{"type": "browser", "url": "https://accounts.example/login"}
	raw, _ = json.Marshal(manifest)
	if err := os.WriteFile(manifestPath, raw, 0600); err != nil {
		t.Fatal(err)
	}
	beforeWarmups := warmups
	var beforeRevision, afterRevision int64
	if err := db.QueryRow(`SELECT revision FROM connector_connection WHERE owner_id='alice' AND connector_id=?`, publicName).Scan(&beforeRevision); err != nil {
		t.Fatal(err)
	}
	for _, loginSession := range []string{"", "foreign", "missing"} {
		body, _ := json.Marshal(map[string]any{"session_id": loginSession, "set": []any{}, "remove": []any{}})
		call("PUT", "/connection", publicName, "", string(body), 403)
	}
	func() {
		original := store.DB
		closed, err := sql.Open("sqlite", ":memory:")
		if err != nil {
			t.Fatal(err)
		}
		if err := closed.Close(); err != nil {
			t.Fatal(err)
		}
		store.DB = closed
		defer func() { store.DB = original }()
		call("PUT", "/connection", publicName, "", `{"session_id":"one","set":[],"remove":[]}`, 503)
	}()
	if err := db.QueryRow(`SELECT revision FROM connector_connection WHERE owner_id='alice' AND connector_id=?`, publicName).Scan(&afterRevision); err != nil || afterRevision != beforeRevision || warmups != beforeWarmups {
		t.Fatal("rejected login mutated connection/runtime", err)
	}
	view = call("GET", "/connection", publicName, "", "", 200)
	if !strings.Contains(view.Body.String(), `"authorization":{"type":"browser"`) {
		t.Fatal("missing browser login declaration", view.Body.String())
	}
	call("PUT", "/connection", publicName, "", `{"session_id":"one","set":[],"remove":[]}`, 200)
	var selection string
	if err := db.QueryRow(`SELECT plugin_selection FROM sessions WHERE id='one'`).Scan(&selection); err != nil || selection != "[]" {
		t.Fatal("connecting changed chat activation", selection, err)
	}
	if _, err := store.Admit(ctx, sessionmcp.Identity{UserID: "alice", SessionID: "one"}, "plugin:"+publicName+"/erp", sessionmcp.AgentPurpose); err != nil {
		t.Fatal("browser connector required selection", err)
	}
	for _, purpose := range []sessionmcp.Purpose{sessionmcp.WebPurpose, sessionmcp.ResourcePurpose, sessionmcp.EntityPurpose} {
		if _, err := store.Admit(ctx, sessionmcp.Identity{UserID: "alice", SessionID: "one"}, "plugin:"+publicName+"/erp", purpose); err == nil {
			t.Fatal("connection bypassed business activation", purpose)
		}
	}
	for _, purpose := range []sessionmcp.Purpose{sessionmcp.AppResourcePurpose, sessionmcp.AppWebPurpose} {
		if _, err := store.Admit(ctx, sessionmcp.Identity{UserID: "alice", SessionID: "one"}, "plugin:"+publicName+"/erp", purpose); err != nil {
			t.Fatal("connected connector should admit exact-source MCP App purpose", purpose, err)
		}
	}
	// CRUD shares the existing personal directory and encrypted account config.
	call("PATCH", "/api/connectors/connector.builtin.erpnext", "connector.builtin.erpnext", "", `{"display_name":"不可修改"}`, 403)
	call("DELETE", "/api/connectors/connector.builtin.erpnext", "connector.builtin.erpnext", "", "", 403)
	h.discoverRemote = func(_ context.Context, endpoint, token string) ([]*mcp.Tool, error) {
		if endpoint != "https://crm.example/mcp" || token != "private-test-value" {
			t.Fatal("remote credentials were not retained")
		}
		return []*mcp.Tool{{Name: "customers_list", InputSchema: map[string]any{"type": "object"}}}, nil
	}
	created := call("POST", "/api/connectors", "", "", `{"display_name":"客户服务","description":"查询客户","url":"https://crm.example/mcp","bearer_token":"private-test-value"}`, 200)
	var saved struct{ Name string }
	if err := json.Unmarshal(created.Body.Bytes(), &saved); err != nil {
		t.Fatal(err)
	}
	slug, ok := sessionmcp.PersonalConnectorSlug(saved.Name)
	if !ok {
		t.Fatal("not a personal connector", saved.Name)
	}
	packagePath := filepath.Join(home, ".blade/connectors", slug)
	_ = filepath.WalkDir(packagePath, func(path string, entry os.DirEntry, err error) error {
		if err != nil {
			t.Fatal(err)
		}
		if !entry.IsDir() {
			content, err := os.ReadFile(path)
			if err != nil || strings.Contains(string(content), "private-test-value") {
				t.Fatal("secret saved in package", path, err)
			}
		}
		return nil
	})
	call("PUT", "/connection", saved.Name, "", `{ "set":[], "remove":[] }`, 200)
	call("PATCH", "/api/connectors/"+saved.Name, saved.Name, "", `{"display_name":"新客户服务","description":"新版查询","url":"https://crm.example/mcp"}`, 200)
	view = call("GET", "/connection", saved.Name, "", "", 200)
	if !strings.Contains(view.Body.String(), `"status":"connected"`) {
		t.Fatal("same endpoint edit disconnected account")
	}
	_, _, remotePackage, err := store.PackageFor(ctx, "alice", "company", saved.Name)
	if err != nil || remotePackage.DisplayName != "新客户服务" || len(remotePackage.Connector.Operations) != 1 {
		t.Fatal("remote package not discovered", remotePackage, err)
	}
	if _, _, _, err := store.PackageFor(ctx, "bob", "company", saved.Name); err == nil {
		t.Fatal("another user can read the connector")
	}
	call("PUT", "/connection", name, "", `{"set":[{"path":"/base_url","value":"https://erp.example"},{"path":"/username","value":"alice"},{"path":"/password","value":"private-test-value"}],"remove":[]}`, 200)
	call("PATCH", "/api/connectors/"+name, name, "", `{"display_name":"我的 ERP","description":"说明已更新"}`, 200)
	view = call("GET", "/connection", name, "", "", 200)
	if !strings.Contains(view.Body.String(), "我的 ERP") || !strings.Contains(view.Body.String(), `"status":"connected"`) {
		t.Fatal("metadata edit disconnected account", view.Body.String())
	}
	call("PATCH", "/api/connectors/"+saved.Name, saved.Name, "", `{"display_name":"新客户服务","bearer_token":"changed-test-only"}`, 200)
	view = call("GET", "/connection", saved.Name, "", "", 200)
	if !strings.Contains(view.Body.String(), `"status":"disconnected"`) {
		t.Fatal("changed token retained connection")
	}
	// Changing the endpoint without a replacement credential cannot send or
	// retain the credential belonging to the previous endpoint.
	h.discoverRemote = func(_ context.Context, endpoint, token string) ([]*mcp.Tool, error) {
		if endpoint != "https://replacement.example/mcp" || token != "" {
			t.Fatal("old endpoint credential escaped", endpoint)
		}
		return []*mcp.Tool{{Name: "customers_list", InputSchema: map[string]any{"type": "object"}}}, nil
	}
	call("PATCH", "/api/connectors/"+saved.Name, saved.Name, "", `{"display_name":"替换服务","url":"https://replacement.example/mcp"}`, 200)
	if err := db.QueryRow(`SELECT COUNT(*) FROM plugin_configuration WHERE plugin_id=?`, saved.Name).Scan(&count); err != nil || count != 0 {
		t.Fatal("old endpoint credential retained", count, err)
	}
	call("PATCH", "/api/connectors/"+saved.Name, saved.Name, "", `{"display_name":"替换服务","bearer_token":"replacement-test-only"}`, 200)
	// Broken packages must remain removable, including their encrypted config.
	if err := os.WriteFile(filepath.Join(packagePath, "plugin.json"), []byte("invalid json"), 0600); err != nil {
		t.Fatal(err)
	}
	listed := call("GET", "/api/connectors", "", "", "", 200)
	var brokenList struct {
		Connectors []struct {
			Name              string
			Available, Active bool
			Source            string
		}
	}
	if err := json.Unmarshal(listed.Body.Bytes(), &brokenList); err != nil {
		t.Fatal(err)
	}
	foundBroken := false
	for _, item := range brokenList.Connectors {
		if item.Name == saved.Name {
			foundBroken = !item.Available && !item.Active && item.Source == "personal"
		}
	}
	if !foundBroken {
		t.Fatal("unselected broken personal connector missing from management", listed.Body.String())
	}
	call("DELETE", "/api/connectors/"+saved.Name, saved.Name, "", "", 200)
	if _, err := os.Stat(packagePath); !os.IsNotExist(err) {
		t.Fatal("connector package survived deletion", err)
	}
	if err := db.QueryRow(`SELECT COUNT(*) FROM plugin_configuration WHERE plugin_id=?`, saved.Name).Scan(&count); err != nil || count != 0 {
		t.Fatal("deleted credentials retained", count, err)
	}

	beforeLogouts := logouts
	call("DELETE", "/api/connectors/"+publicName, publicName, "", "", 200)
	if logouts != beforeLogouts+1 {
		t.Fatal("CRUD delete skipped remote disconnect", logouts, beforeLogouts)
	}

	// Reject an oversized account catalog before resolving thousands of paths.
	if _, err := db.Exec(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<4096)
		INSERT INTO connector_connection SELECT 'alice','connector.personal.budget-'||i,'company','digest',0,1,'connected','','','' FROM n`); err != nil {
		t.Fatal(err)
	}
	if _, err := store.ConnectedConnectors(ctx, sessionmcp.Identity{UserID: "alice", SessionID: "two"}); err == nil {
		t.Fatal("unbounded connected catalog accepted")
	}

}
