package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/feishu"
	"github.com/blade-hq/blade-agent/ba/internal/host/managedconnectors"
	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/blade-hq/blade-agent/ba/internal/host/workspace"
	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const serverArtifactID = "artifact-0123456789abcdef0123456789abcdef"

type managedFilesFixture struct {
	broker                               *managedconnectors.Broker
	store                                *sessionmcp.Store
	config                               *pluginconfig.Store
	files                                *pluginFileService
	dispatcher                           *sessionmcp.Dispatcher
	root                                 string
	metadata                             map[string]any
	uploads, toolCalls, mcpRequests      atomic.Int32
	authorizationPlans                   atomic.Int32
	mcpFault                             atomic.Int32
	failDownload, nativeFailure, corrupt atomic.Bool
	mu                                   sync.Mutex
	uploaded                             []byte
}

func managedFiles(t *testing.T) *managedFilesFixture {
	t.Helper()
	ctx := context.Background()
	files, root := testPluginFiles(t)
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	// SQLite 测试夹具串行复用连接，避免目录观察与状态写入争用数据库锁。
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { db.Close() })
	for _, q := range []string{
		`CREATE TABLE users(id TEXT,org_id TEXT)`, `INSERT INTO users VALUES('alice','org'),('bob','org')`,
		`CREATE TABLE sessions(id TEXT,user_id TEXT,plugin_selection TEXT)`, `INSERT INTO sessions VALUES('alice-one','alice','[]'),('bob-one','bob','[]')`,
		`CREATE TABLE plugin_installation(org_id TEXT,owner_id TEXT,plugin_id TEXT,digest TEXT,package_root TEXT)`,
		`CREATE TABLE plugin_configuration(org_id TEXT,owner_id TEXT,plugin_id TEXT,scope TEXT,ciphertext TEXT,revision BIGINT,status TEXT,PRIMARY KEY(org_id,owner_id,plugin_id,scope))`,
		sessionmcp.ConnectorRulesSchema,
		`CREATE TABLE connector_connection(owner_id TEXT,connector_id TEXT,org_id TEXT,package_digest TEXT,config_revision BIGINT,revision BIGINT,status TEXT,state_ciphertext TEXT,account_label TEXT,verified_at TEXT,PRIMARY KEY(owner_id,connector_id))`,
	} {
		if _, err = db.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	config, err := pluginconfig.New(ctx, db, filepath.Join(t.TempDir(), "keys"), filepath.Join(t.TempDir(), "control"))
	if err != nil {
		t.Fatal(err)
	}
	f := &managedFilesFixture{files: files, root: root, config: config}
	resultData := []byte("downloaded report")
	digest := sha256.Sum256(resultData)
	f.metadata = map[string]any{"artifact_id": serverArtifactID, "name": "report.txt", "size": len(resultData), "sha256": hex.EncodeToString(digest[:]), "content_type": "text/plain", "reference_scope": map[string]any{"connection_id": "sw-alice", "app_id": "app-current"}, "download_path": "http://ignored.example/file", "expires_at": 2000000000}
	remote := mcp.NewServer(&mcp.Implementation{Name: "SW-files", Version: "1"}, nil)
	for _, name := range []string{"drive_upload", "drive_download"} {
		name := name
		properties := map[string]any{"connection_id": map[string]any{"type": "string"}, "request_id": map[string]any{"type": "string"}, "reference_scope": map[string]any{"type": "object"}}
		required := []string{"connection_id", "request_id", "reference_scope"}
		if name == "drive_upload" {
			properties["artifact_id"] = map[string]any{"type": "string"}
			required = append(required, "artifact_id")
		}
		remote.AddTool(&mcp.Tool{Name: name, InputSchema: map[string]any{"type": "object", "properties": properties, "required": required, "additionalProperties": false}}, func(_ context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			f.toolCalls.Add(1)
			var args map[string]any
			_ = json.Unmarshal(req.Params.Arguments, &args)
			if args["connection_id"] != "sw-alice" || args["request_id"] != "original-request" {
				t.Error("private binding/request ID changed", args)
			}
			if name == "drive_upload" && args["artifact_id"] != serverArtifactID {
				t.Error("session file was not staged", args)
			}
			metadata, _ := json.Marshal(req.Params.Meta)
			if strings.Contains(string(metadata), "sk-blade") || strings.Contains(string(metadata), "api/plugin-files") || strings.Contains(string(metadata), "contract.txt") {
				t.Error("managed transfer exposed secrets or local paths", string(metadata))
			}
			output := map[string]any{"ok": !f.nativeFailure.Load(), "data": f.metadata}
			encoded, _ := json.Marshal(output)
			return &mcp.CallToolResult{IsError: f.nativeFailure.Load(), StructuredContent: output, Content: []mcp.Content{&mcp.TextContent{Text: string(encoded)}}}, nil
		})
	}
	mcpHTTP := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return remote }, &mcp.StreamableHTTPOptions{JSONResponse: true})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer sk-blade-v3-private" {
			t.Error("SW did not receive server PAT")
		}
		if r.URL.Path == "/mcp" {
			f.mcpRequests.Add(1)
			if fault := f.mcpFault.Load(); fault != 0 {
				if fault < 0 {
					connection, _, err := w.(http.Hijacker).Hijack()
					if err == nil {
						_ = connection.Close()
					}
					return
				}
				http.Error(w, "private upstream error sk-blade-v3-private", int(fault))
				return
			}
			mcpHTTP.ServeHTTP(w, r)
			return
		}
		if r.URL.Path == "/v1/connections/sw-alice/authorization-plans" {
			f.authorizationPlans.Add(1)
			w.Write([]byte(`{"recovery_requirements":[]}`))
			return
		}
		if !strings.HasPrefix(r.URL.Path, "/v1/connections/sw-alice/files") {
			t.Error("wrong fixed file route", r.URL.Path)
		}
		if r.Method == http.MethodPost {
			f.uploads.Add(1)
			if err := r.ParseMultipartForm(1024); err != nil {
				t.Error(err)
				return
			}
			defer r.MultipartForm.RemoveAll()
			file, _, err := r.FormFile("file")
			if err != nil {
				t.Error(err)
				return
			}
			defer file.Close()
			data, _ := io.ReadAll(file)
			f.mu.Lock()
			f.uploaded = data
			f.mu.Unlock()
			if r.FormValue("request_id") != "original-request" {
				t.Error("stage request identity changed")
			}
			_ = json.NewEncoder(w).Encode(f.metadata)
			return
		}
		if f.failDownload.Load() {
			http.Error(w, `{"detail":"wrong app"}`, 404)
			return
		}
		w.Header().Set("X-Artifact-SHA256", hex.EncodeToString(digest[:]))
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Disposition", `attachment; filename="report.txt"`)
		if f.corrupt.Load() {
			w.Write(bytes.Repeat([]byte("x"), len(resultData)))
			return
		}
		w.Write(resultData)
	}))
	t.Cleanup(upstream.Close)
	f.broker = feishu.NewBroker(config, managedconnectors.NewSuperWorkClient(upstream.URL))
	pc := &pluginConfigHandler{store: config, database: db}
	files.ManagedBrokers = map[string]*managedconnectors.Broker{feishu.Name: f.broker}
	files.ManagedIdentity = pc.identityForUser
	f.store = &sessionmcp.Store{DB: db, Workspace: root, Config: pluginConfigurationProvider{config}, Connections: config, ManagedConnectors: map[string]sessionmcp.ManagedConnector{feishu.Name: {Admission: managedConnectorAdmission(f.broker), CheckTool: f.broker.CheckTool}}, Local: &sessionmcp.LocalConnectors{BuiltinRoot: "../../../builtin/connectors", CacheRoot: filepath.Join(root, "cache")}}
	_, _, pkg, err := f.store.PackageFor(ctx, "alice", "org", feishu.Name)
	if err != nil {
		t.Fatal(err)
	}
	id := pluginconfig.Identity{OrgID: "org", UserID: "alice"}
	c, err := config.BeginConnection(ctx, id, feishu.Name, pkg.AuthorizationDigest, 0)
	if err != nil {
		t.Fatal(err)
	}
	state := map[string]any{"connection_id": "sw-alice", "app_id": "app-current", "pat": "sk-blade-v3-private", "enabled": true, "capabilities": []string{"drive_upload", "drive_download"}, "operation_capabilities": map[string]string{"drive_upload": "drive_upload", "drive_download": "drive_download"}}
	if err = config.SaveConnection(ctx, id, feishu.Name, c, state, "Alice", true); err != nil {
		t.Fatal(err)
	}
	f.dispatcher = sessionmcp.NewDispatcher(f.store, sessionmcp.HTTPConnector)
	f.dispatcher.Files = files
	t.Cleanup(func() { f.dispatcher.Close() })
	return f
}

func TestManagedMCPStagesExplicitSessionFileAndWritesVerifiedArtifact(t *testing.T) {
	f := managedFiles(t)
	identity := sessionmcp.Identity{UserID: "alice", SessionID: "alice-one"}
	source := "plugin:" + feishu.Name + "/feishu"
	args := managedArtifactArgs()
	ctx := sessionmcp.WithFileRequest(context.Background(), sessionmcp.FileRequest{Read: []string{"contract.txt"}})
	result, err := f.dispatcher.AdmitAndDispatch(ctx, identity, source, "drive_upload", args, sessionmcp.AgentPurpose)
	if err != nil || result.IsError || f.uploads.Load() != 1 || f.toolCalls.Load() != 1 {
		t.Fatal(result, err, f.uploads.Load(), f.toolCalls.Load())
	}
	if _, exists := args["artifact_id"]; exists {
		t.Fatal("caller arguments mutated")
	}
	f.mu.Lock()
	uploaded := string(f.uploaded)
	f.mu.Unlock()
	if uploaded != "alice-one" {
		t.Fatal("wrong session file read", uploaded)
	}
	ctx = sessionmcp.WithFileRequest(context.Background(), sessionmcp.FileRequest{Write: "report.txt"})
	result, err = f.dispatcher.AdmitAndDispatch(ctx, identity, source, "drive_download", args, sessionmcp.AgentPurpose)
	if err != nil || result.IsError {
		t.Fatal(result, err)
	}
	metadata := result.Meta[sessionmcp.Namespace+"file_result"].(map[string]any)
	artifact := metadata["artifact"].(map[string]any)
	relative := artifact["file_path"].(string)
	data, err := os.ReadFile(filepath.Join(f.root, "alice-one", relative))
	if err != nil || string(data) != "downloaded report" {
		t.Fatal(relative, string(data), err)
	}
	if !strings.HasPrefix(relative, "plugin-output/") {
		t.Fatal("file was not isolated", relative)
	}
	if text := result.Content[len(result.Content)-1].(*mcp.TextContent).Text; !strings.Contains(text, relative) {
		t.Fatal("agent was not told where the file was saved", text)
	}
}

func TestManagedMCPFileBoundaryRejectsEscapesOverridesAndForeignSessions(t *testing.T) {
	f := managedFiles(t)
	source := "plugin:" + feishu.Name + "/feishu"
	identity := sessionmcp.Identity{UserID: "alice", SessionID: "alice-one"}
	outside := filepath.Join(f.root, "outside.txt")
	if err := os.WriteFile(outside, []byte("private"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(f.root, "alice-one", "linked.txt")); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"../outside.txt", "/etc/passwd", "linked.txt"} {
		ctx := sessionmcp.WithFileRequest(context.Background(), sessionmcp.FileRequest{Read: []string{name}})
		if _, err := f.dispatcher.AdmitAndDispatch(ctx, identity, source, "drive_upload", managedArtifactArgs(), sessionmcp.AgentPurpose); err == nil {
			t.Fatal("escape accepted", name)
		}
	}
	ctx := sessionmcp.WithFileRequest(context.Background(), sessionmcp.FileRequest{Read: []string{"contract.txt"}})
	if _, err := f.dispatcher.AdmitAndDispatch(ctx, identity, source, "drive_upload", func() map[string]any { a := managedArtifactArgs(); a["artifact_id"] = "other-app-artifact"; return a }(), sessionmcp.AgentPurpose); err == nil {
		t.Fatal("explicit foreign artifact overwritten")
	}
	if _, err := f.dispatcher.AdmitAndDispatch(ctx, sessionmcp.Identity{UserID: "bob", SessionID: "alice-one"}, source, "drive_upload", managedArtifactArgs(), sessionmcp.AgentPurpose); err == nil {
		t.Fatal("foreign session read")
	}
	if f.uploads.Load() != 0 || f.toolCalls.Load() != 0 {
		t.Fatal("invalid file request escaped", f.uploads.Load(), f.toolCalls.Load())
	}
}

func TestManagedDownloadFailuresDoNotPublishOutputFile(t *testing.T) {
	for _, kind := range []string{"native error", "missing", "corrupt"} {
		t.Run(kind, func(t *testing.T) {
			f := managedFiles(t)
			switch kind {
			case "native error":
				f.nativeFailure.Store(true)
			case "missing":
				f.failDownload.Store(true)
			case "corrupt":
				f.corrupt.Store(true)
			}
			ctx := sessionmcp.WithFileRequest(context.Background(), sessionmcp.FileRequest{Write: "must-not-exist.txt"})
			result, err := f.dispatcher.AdmitAndDispatch(ctx, sessionmcp.Identity{UserID: "alice", SessionID: "alice-one"}, "plugin:"+feishu.Name+"/feishu", "drive_download", managedArtifactArgs(), sessionmcp.AgentPurpose)
			if err == nil && (result == nil || !result.IsError) {
				t.Fatal("failed download reported success", result)
			}
			matches, _ := filepath.Glob(filepath.Join(f.root, "alice-one", "plugin-output", "*", "must-not-exist.txt"))
			if len(matches) != 0 {
				t.Fatal("failed download committed output", matches)
			}
		})
	}
}

func TestManagedFileHTTPProxyUsesAuthenticationAndSameOriginPaths(t *testing.T) {
	f := managedFiles(t)
	h := &connectorHandler{store: f.store, managed: map[string]*managedconnectors.Broker{feishu.Name: f.broker}, config: &pluginConfigHandler{store: f.config, database: f.config.DB, identity: func(_ context.Context, r *http.Request) (string, *bladeauth.Claims, error) {
		if r.Header.Get("X-Test-User") == "" {
			return "", nil, errors.New("not logged in")
		}
		return r.Header.Get("X-Test-User"), &bladeauth.Claims{Sub: r.Header.Get("X-Test-User")}, nil
	}}, resolvePAT: func(context.Context, string, string) (string, error) { return "sk-blade-v3-private", nil }}
	var body bytes.Buffer
	form := multipart.NewWriter(&body)
	_ = form.WriteField("request_id", "original-request")
	part, _ := form.CreateFormFile("file", "input.txt")
	part.Write([]byte("from browser"))
	form.Close()
	request := httptest.NewRequest(http.MethodPost, "/api/connectors/"+feishu.Name+"/files", &body)
	request.SetPathValue("name", feishu.Name)
	request.Header.Set("Content-Type", form.FormDataContentType())
	request.Header.Set("X-Test-User", "alice")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, request)
	if w.Code != 200 || !strings.Contains(w.Body.String(), "/api/connectors/") || strings.Contains(w.Body.String(), "sk-blade") || strings.Contains(w.Body.String(), "ignored.example") {
		t.Fatal(w.Code, w.Body.String())
	}
	for _, user := range []string{"alice", "bob", ""} {
		request = httptest.NewRequest(http.MethodGet, "/api/connectors/"+feishu.Name+"/files/"+serverArtifactID, nil)
		request.SetPathValue("name", feishu.Name)
		request.SetPathValue("artifact_id", serverArtifactID)
		request.Header.Set("X-Test-User", user)
		w = httptest.NewRecorder()
		h.ServeHTTP(w, request)
		if user == "alice" {
			if w.Code != 200 || w.Body.String() != "downloaded report" || w.Header().Get("X-Content-Type-Options") != "nosniff" || !strings.HasPrefix(w.Header().Get("Content-Disposition"), "attachment") {
				t.Fatal(w.Code, w.Header(), w.Body.String())
			}
		} else if w.Code == 200 {
			t.Fatal("private file exposed", user)
		}
	}
}

func managedArtifactArgs() map[string]any {
	return map[string]any{"request_id": "original-request", "reference_scope": map[string]any{"connection_id": "sw-alice", "app_id": "app-current"}}
}

func TestManagedFileScopeRejectedBeforeSessionFileIO(t *testing.T) {
	for _, kind := range []string{"missing", "old app", "other connection", "disabled", "unselected", "foreign user"} {
		t.Run(kind, func(t *testing.T) {
			f := managedFiles(t)
			var resolves atomic.Int32
			original := f.files.Resolve
			f.files.Resolve = func(ctx context.Context, id string) (*workspace.PinnedRoot, error) {
				resolves.Add(1)
				return original(ctx, id)
			}
			args := managedArtifactArgs()
			switch kind {
			case "missing":
				delete(args, "reference_scope")
			case "old app":
				args["reference_scope"] = map[string]any{"connection_id": "sw-alice", "app_id": "old-app"}
			case "other connection":
				args["reference_scope"] = map[string]any{"connection_id": "other", "app_id": "app-current"}
			}
			identity := sessionmcp.Identity{UserID: "alice", SessionID: "alice-one"}
			id := pluginconfig.Identity{OrgID: "org", UserID: "alice"}
			if kind == "disabled" {
				if err := f.broker.Disconnect(context.Background(), id); err != nil {
					t.Fatal(err)
				}
			}
			if kind == "unselected" {
				connection, err := f.config.ReadConnection(context.Background(), id, feishu.Name)
				if err != nil {
					t.Fatal(err)
				}
				connection.State["capabilities"] = []string{}
				if err = f.config.SaveConnection(context.Background(), id, feishu.Name, connection, connection.State, "Alice", true); err != nil {
					t.Fatal(err)
				}
			}
			if kind == "foreign user" {
				identity.UserID = "bob"
			}
			ctx := sessionmcp.WithFileRequest(context.Background(), sessionmcp.FileRequest{Read: []string{"contract.txt"}})
			if _, err := f.dispatcher.AdmitAndDispatch(ctx, identity, "plugin:"+feishu.Name+"/feishu", "drive_upload", args, sessionmcp.AgentPurpose); err == nil {
				t.Fatal("invalid scope accepted")
			}
			if kind == "unselected" && f.authorizationPlans.Load() != 1 {
				t.Fatal("missing capability did not query its authorization plan", f.authorizationPlans.Load())
			}
			if resolves.Load() != 0 || f.uploads.Load() != 0 || f.toolCalls.Load() != 0 || f.mcpRequests.Load() != 0 {
				t.Fatal("stale references caused file IO or MCP execution", resolves.Load(), f.uploads.Load(), f.toolCalls.Load())
			}
		})
	}
}

func TestManagedDownloadRenamesWithoutOverwriteAndRejectsCorruption(t *testing.T) {
	f := managedFiles(t)
	ctx := context.Background()
	id := sessionmcp.Identity{UserID: "alice", SessionID: "alice-one"}
	admitted, err := f.store.Admit(ctx, id, "plugin:"+feishu.Name+"/feishu", sessionmcp.AgentPurpose)
	if err != nil {
		t.Fatal(err)
	}
	request := sessionmcp.FileRequest{Write: "report.txt"}
	call, err := f.files.Begin(ctx, id, admitted, request)
	if err != nil {
		t.Fatal(err)
	}
	defer call.Close()
	c := call.(*managedArtifactCall)
	// 模拟输出目录已有同名文件，包含符号链接时也不得跟随覆盖。
	if err = c.resolver.WriteFile(ctx, id.UserID, id.SessionID, c.output, []byte("原文件")); err != nil {
		t.Fatal(err)
	}
	original := c.output
	result := &mcp.CallToolResult{StructuredContent: map[string]any{"ok": true, "data": f.metadata}}
	if err = c.Complete(result); err != nil {
		t.Fatal(err)
	}
	if c.output == original || !strings.HasSuffix(c.output, "report_1.txt") {
		t.Fatal("未按重名规则换名", c.output)
	}
	content, _, err := c.resolver.OpenRegularStrict(ctx, id.UserID, id.SessionID, original)
	if err != nil {
		t.Fatal(err)
	}
	data, _ := io.ReadAll(content)
	content.Close()
	if string(data) != "原文件" {
		t.Fatal("原文件被覆盖")
	}
	first := c.output
	f.corrupt.Store(true)
	if err = c.Complete(result); err == nil {
		t.Fatal("损坏附件写入成功")
	}
	if c.output != first {
		t.Fatal("校验失败改变输出路径")
	}
	exists, err := c.resolver.EntryExists(ctx, id.UserID, id.SessionID, strings.TrimSuffix(first, "_1.txt")+"_2.txt")
	if err != nil || exists {
		t.Fatal("校验失败产生半文件", err)
	}
}
