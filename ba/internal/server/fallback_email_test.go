package server

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"github.com/blade-hq/blade-agent/ba/internal/host/actiongate"
	bsspb "github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"google.golang.org/grpc"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/blade-hq/blade-agent/ba/internal/host/workspace"
	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
	_ "github.com/jackc/pgx/v5/stdlib"
)

func TestFallbackEmailConnectorSQLMCPHTTP(t *testing.T) {
	t.Run("SQLite", func(t *testing.T) {
		db, e := sql.Open("sqlite", filepath.Join(t.TempDir(), "db"))
		if e != nil {
			t.Fatal(e)
		}
		t.Cleanup(func() { _ = db.Close() })
		testFallbackEmailConnector(t, db, false)
	})
	t.Run("PostgreSQL", func(t *testing.T) {
		endpoint := os.Getenv("BLADE_TEST_POSTGRES_URL")
		if endpoint == "" {
			t.Skip("BLADE_TEST_POSTGRES_URL not configured")
		}
		admin, e := sql.Open("pgx", endpoint)
		if e != nil {
			t.Fatal(e)
		}
		defer admin.Close()
		schema := fmt.Sprintf("email_%d", time.Now().UnixNano())
		if _, e = admin.Exec("CREATE SCHEMA " + schema); e != nil {
			t.Fatal(e)
		}
		defer admin.Exec("DROP SCHEMA " + schema + " CASCADE")
		u, e := url.Parse(endpoint)
		if e != nil {
			t.Fatal(e)
		}
		q := u.Query()
		q.Set("search_path", schema)
		u.RawQuery = q.Encode()
		db, e := sql.Open("pgx", u.String())
		if e != nil {
			t.Fatal(e)
		}
		defer db.Close()
		testFallbackEmailConnector(t, db, true)
	})
}
func testFallbackEmailConnector(t *testing.T, db *sql.DB, postgres bool) {
	ctx := context.Background()
	base := t.TempDir()
	for _, q := range []string{
		`CREATE TABLE users(id TEXT PRIMARY KEY,org_id TEXT,display_name TEXT)`,
		`CREATE TABLE user_admins(user_id TEXT,source TEXT)`,
		`CREATE TABLE sessions(id TEXT PRIMARY KEY,user_id TEXT,plugin_selection TEXT)`,
		`CREATE TABLE plugin_installation(org_id TEXT,owner_id TEXT,plugin_id TEXT,digest TEXT,package_root TEXT)`,
		`CREATE TABLE plugin_configuration(org_id TEXT,owner_id TEXT,plugin_id TEXT,scope TEXT,ciphertext TEXT,revision BIGINT,status TEXT,PRIMARY KEY(org_id,owner_id,plugin_id,scope))`,
		`CREATE TABLE connector_connection(owner_id TEXT,connector_id TEXT,org_id TEXT,package_digest TEXT,config_revision BIGINT,revision BIGINT,status TEXT,state_ciphertext TEXT,account_label TEXT,verified_at TEXT,PRIMARY KEY(owner_id,connector_id))`,
		sessionmcp.ConnectorRulesSchema,
		`CREATE TABLE fallback_email_identity(owner_id TEXT PRIMARY KEY,address TEXT UNIQUE NOT NULL)`,
		`CREATE TABLE fallback_email_delivery(owner_id TEXT,request_id TEXT,digest TEXT,payload TEXT,created_at BIGINT,provider_id TEXT,status TEXT,PRIMARY KEY(owner_id,request_id))`,
		`INSERT INTO users VALUES('alice','org','Alice'),('bob','org','Bob'),('admin','org','Admin')`,
		`INSERT INTO sessions VALUES('web-session','alice','[]'),('pa-session','alice','[]'),('bob-session','bob','[]')`,
	} {
		if _, e := db.Exec(q); e != nil {
			t.Fatal(e)
		}
	}
	config, e := pluginconfig.New(ctx, db, filepath.Join(base, "secrets"), filepath.Join(base, "control"))
	if e != nil {
		t.Fatal(e)
	}
	var mu sync.Mutex
	sent := []map[string]any{}
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "GET" {
			fmt.Fprint(w, `{"last_event":"delivered"}`)
			return
		}
		var message map[string]any
		if e := json.NewDecoder(r.Body).Decode(&message); e != nil {
			t.Error(e)
		}
		if r.Header.Get("Authorization") != "Bearer private-provider-key" || r.Header.Get("Idempotency-Key") == "" {
			t.Error("provider credential/key missing")
		}
		mu.Lock()
		sent = append(sent, message)
		mu.Unlock()
		if message["subject"] == "冻结不确定" {
			http.Error(w, "uncertain provider outcome", 503)
			return
		}
		fmt.Fprint(w, `{"id":"provider-receipt"}`)
	}))
	defer provider.Close()
	service := &pluginconfig.EmailService{Store: config, Endpoint: provider.URL, HTTP: provider.Client()}
	store := &sessionmcp.Store{DB: db, Postgres: postgres, Workspace: base, Config: pluginConfigurationProvider{config}, Connections: config, FallbackEmail: service, Local: &sessionmcp.LocalConnectors{BuiltinRoot: "../../../builtin/connectors", CacheRoot: filepath.Join(base, "cache"), UserHome: func(context.Context, string) (string, error) { return filepath.Join(base, "home"), nil }}}
	files := &WorkspaceFileHandlers{Resolver: workspace.NewResolver(base)}
	if e := os.MkdirAll(filepath.Join(base, "pa-session", "workspace", "uploads"), 0700); e != nil {
		t.Fatal(e)
	}
	if e := os.WriteFile(filepath.Join(base, "pa-session", "workspace", "uploads", "user.txt"), []byte("用户附件"), 0600); e != nil {
		t.Fatal(e)
	}
	dispatcher := sessionmcp.NewDispatcher(store, fallbackEmailConnector(service, fallbackEmailAttachmentReader(files), nil))
	defer dispatcher.Close()
	dispatcher.NativeActions = map[string]map[string]sessionmcp.NativeAction{pluginconfig.FallbackEmailName: {"send_email": fallbackEmailAction(service, fallbackEmailAttachmentReader(files))}}
	identity := func(_ context.Context, r *http.Request) (string, *bladeauth.Claims, error) {
		u := r.Header.Get("X-Test-User")
		admin := u == "admin"
		return u, &bladeauth.Claims{IsAdmin: &admin}, nil
	}
	h := &connectorHandler{email: service, store: store, dispatcher: dispatcher, config: &pluginConfigHandler{store: config, database: db, identity: identity, admin: &sessionConsoleHandler{database: db}}}
	call := func(method, path, user, body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.Header.Set("X-Test-User", user)
		if strings.Contains(path, "/connection") {
			r.SetPathValue("name", pluginconfig.FallbackEmailName)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	// Configuration must be inaccessible to ordinary accounts, before and after setup.
	if w := call("GET", fallbackEmailConfigPath, "alice", ""); w.Code != 403 {
		t.Fatal(w.Code, w.Body)
	}
	if w := call("GET", connectorListPath, "alice", ""); strings.Contains(w.Body.String(), pluginconfig.FallbackEmailName) {
		t.Fatal("disabled connector advertised", w.Body)
	}
	if w := call("PUT", fallbackEmailConfigPath, "admin", `{"enabled":true,"api_key":"private-provider-key"}`); w.Code != 200 || strings.Contains(w.Body.String(), "private-provider-key") {
		t.Fatal(w.Code, w.Body)
	}
	var cipher string
	if e := db.QueryRow(`SELECT ciphertext FROM plugin_configuration WHERE plugin_id=$1`, pluginconfig.FallbackEmailName).Scan(&cipher); e != nil || strings.Contains(cipher, "private-provider-key") {
		t.Fatal("provider key not encrypted", e)
	}
	connection := connectorListPath + "/" + pluginconfig.FallbackEmailName + "/connection"
	if w := call("PUT", connection, "alice", `{"set":[],"remove":[]}`); w.Code != 200 {
		t.Fatal("connect failed", w.Code, w.Body)
	}
	if w := call("GET", connectorListPath, "alice", ""); w.Code != 200 || !strings.Contains(w.Body.String(), pluginconfig.FallbackEmailName) || strings.Contains(w.Body.String(), "private-provider-key") {
		t.Fatal(w.Code, w.Body)
	}
	if _, e := db.Exec(`UPDATE sessions SET plugin_selection='["connector.builtin.fallback-email"]' WHERE id='web-session'`); e != nil {
		t.Fatal(e)
	}
	source := "plugin:" + pluginconfig.FallbackEmailName + "/mail"
	for _, session := range []string{"web-session", "pa-session"} {
		id := sessionmcp.Identity{UserID: "alice", SessionID: session}
		catalog, e := dispatcher.SearchCatalog(ctx, id)
		if e != nil {
			t.Fatal("lazy catalog", e)
		}
		raw, _ := json.Marshal(catalog)
		if !strings.Contains(string(raw), "send_email") || strings.Contains(string(raw), "private-provider-key") {
			t.Fatal("missing tool or leaked credential", string(raw))
		}
		purpose := sessionmcp.WebPurpose
		if session == "pa-session" {
			purpose = sessionmcp.AgentPurpose
		}
		args := map[string]any{"request_id": session, "to": []string{"recipient@example.com"}, "subject": "交付", "body": "正文", "attachments": []any{map[string]any{"filename": "notes.txt", "content": "短文本"}}}
		if session == "pa-session" {
			args["attachments"] = []any{map[string]any{"filename": "upload.txt", "path": "uploads/user.txt"}}
		}
		result, e := dispatcher.AdmitAndDispatch(ctx, id, source, "send_email", args, purpose)
		if e != nil || result.IsError {
			t.Fatalf("%s: %+v %v", session, result, e)
		}
		repeated, e := dispatcher.AdmitAndDispatch(ctx, id, source, "send_email", args, purpose)
		if e != nil || repeated.IsError {
			t.Fatal(repeated, e)
		}
	}
	if len(sent) != 2 {
		t.Fatal("expected one email per independent consumer", len(sent))
	}
	if sent[0]["from"] != sent[1]["from"] || !strings.Contains(sent[1]["text"].(string), pluginconfig.EmailFooter) {
		t.Fatal("identity/footer changed", sent)
	}
	// Unconnected users cannot borrow another account's connection or receipts.
	if _, e := dispatcher.AdmitAndDispatch(ctx, sessionmcp.Identity{UserID: "bob", SessionID: "bob-session"}, source, "get_email_delivery", map[string]any{"request_id": "web-session"}, sessionmcp.AgentPurpose); e == nil {
		t.Fatal("unconnected user admitted")
	}
	args := map[string]any{"request_id": "escape", "to": []string{"recipient@example.com"}, "subject": "交付", "body": "正文", "attachments": []any{map[string]any{"filename": "other", "path": "../web-session/private"}}}
	result, e := dispatcher.AdmitAndDispatch(ctx, sessionmcp.Identity{UserID: "alice", SessionID: "pa-session"}, source, "send_email", args, sessionmcp.AgentPurpose)
	if e == nil && (result == nil || !result.IsError) {
		t.Fatal("attachment escaped session", result, e)
	}
	// Native mail uses the same durable gate for both ordinary and lazy callers.
	// An unbound invocation is external. No provider call is allowed until the
	// real owner approves; later profile/file changes must not rewrite the send.
	if _, e := db.Exec(actiongate.Schema + `CREATE TABLE prepared_chat_requests(session_id TEXT,client_request_id TEXT,item_id TEXT,payload TEXT); CREATE TABLE queued_chat_messages(id TEXT,session_id TEXT,client_request_id TEXT,execution_id TEXT,target_run_id TEXT);`); e != nil {
		t.Fatal(e)
	}
	gate := &actiongate.Store{DB: db, Postgres: postgres, CipherKey: []byte(strings.Repeat("k", 32))}
	dispatcher.Actions = gate
	invocation := sessionmcp.WithInvocation(ctx, sessionmcp.Invocation{RequestID: "external-request", ExecutionID: "external-run", ToolCallID: "send-frozen"})
	frozenArgs := map[string]any{"request_id": "frozen", "to": []string{"recipient@example.com"}, "subject": "冻结交付", "body": "原正文", "html": "<body>原HTML</body>", "attachments": []any{map[string]any{"filename": "upload.txt", "path": "uploads/user.txt"}}}
	result, e = dispatcher.AdmitAndDispatch(invocation, sessionmcp.Identity{UserID: "alice", SessionID: "pa-session"}, source, "send_email", frozenArgs, sessionmcp.AgentPurpose)
	if e != nil || result == nil || !result.IsError || len(sent) != 2 {
		t.Fatalf("ungated native send: %+v %v sends=%d", result, e, len(sent))
	}
	approvals, e := gate.List(ctx, "alice", "")
	if e != nil || len(approvals) != 1 {
		t.Fatal(approvals, e)
	}
	approval := approvals[0]
	metadata, _ := json.Marshal(result.Meta)
	if strings.Contains(string(metadata), `"frozen":`) || strings.Contains(string(metadata), base64.StdEncoding.EncodeToString([]byte("用户附件"))) {
		t.Fatal("attachment bytes escaped into model metadata")
	}
	public := approval.Public()
	if public.Call.Frozen != nil || approval.Call.Frozen == nil || public.Digest != approval.Digest {
		t.Fatal("public preview changed authoritative action")
	}
	if approval.Call.Preview.Account != sent[0]["from"] || !strings.Contains(approval.Call.Preview.Body, pluginconfig.EmailFooter) || len(anyStrings(approval.Call.Frozen["to"])) != 1 {
		t.Fatal("incomplete frozen preview", approval)
	}
	if _, e = db.Exec(`UPDATE users SET display_name='Changed' WHERE id='alice'`); e != nil {
		t.Fatal(e)
	}
	if e = os.WriteFile(filepath.Join(base, "pa-session", "workspace", "uploads", "user.txt"), []byte("changed attachment"), 0600); e != nil {
		t.Fatal(e)
	}
	_, e = gate.Decide(ctx, "alice", "alice", approval.ID, actiongate.Decision{Revision: approval.Revision, Digest: approval.Digest, Request: "owner-decision", Approve: true}, time.Now())
	if e != nil {
		t.Fatal(e)
	}
	claimed, e := gate.Claim(ctx, "alice", approval.ID, "connector", time.Now())
	if e != nil || claimed == nil {
		t.Fatal(claimed, e)
	}
	executeApprovedConnector(ctx, gate, dispatcher, *claimed)
	completed, e := gate.Get(ctx, "alice", approval.ID)
	if e != nil || completed.State != "succeeded" || len(sent) != 3 {
		t.Fatalf("approved native send failed: %+v %v sends=%d", completed, e, len(sent))
	}
	actual := sent[2]
	if actual["from"] != sent[0]["from"] || actual["text"] != "原正文\n\n"+pluginconfig.EmailFooter || !strings.Contains(actual["html"].(string), "原HTML") {
		t.Fatal("frozen envelope changed", actual)
	}
	content := actual["attachments"].([]any)[0].(map[string]any)["content"].(string)
	decoded, e := base64.StdEncoding.DecodeString(content)
	if e != nil || string(decoded) != "用户附件" {
		t.Fatal("attachment reread after approval", string(decoded), e)
	}
	// Re-executing the same dispatch is fenced before any provider request.
	executeApprovedConnector(ctx, gate, dispatcher, *claimed)
	if len(sent) != 3 {
		t.Fatal("approved dispatch executed twice")
	}

	// A retry uses the provider's stored snapshot, even if the file/profile no
	// longer matches. It returns the original receipt without a second send.
	adapter := fallbackEmailAction(service, fallbackEmailAttachmentReader(files))
	retried, _, e := adapter.Prepare(ctx, sessionmcp.Identity{UserID: "alice", SessionID: "pa-session"}, frozenArgs, nil)
	if e != nil || retried["from"] != actual["from"] {
		t.Fatal("reliable retry rebuilt sender", retried, e)
	}
	if _, e = adapter.Execute(ctx, sessionmcp.Identity{UserID: "alice", SessionID: "pa-session"}, frozenArgs, retried); e != nil || len(sent) != 3 {
		t.Fatal("reliable retry repeated provider send", e, len(sent))
	}
	uncertainArgs := map[string]any{"request_id": "uncertain-frozen", "to": []string{"recipient@example.com"}, "subject": "冻结不确定", "body": "尚未确认"}
	uncertainCtx := sessionmcp.WithInvocation(ctx, sessionmcp.Invocation{RequestID: "external-request", ExecutionID: "external-run", ToolCallID: "uncertain-send"})
	result, e = dispatcher.AdmitAndDispatch(uncertainCtx, sessionmcp.Identity{UserID: "alice", SessionID: "pa-session"}, source, "send_email", uncertainArgs, sessionmcp.AgentPurpose)
	if e != nil || !result.IsError || len(sent) != 3 {
		t.Fatal("uncertain action bypassed approval", result, e)
	}
	approvals, e = gate.List(ctx, "alice", "")
	var uncertain actiongate.Approval
	for _, a := range approvals {
		if a.State == "pending" {
			uncertain = a
		}
	}
	_, e = gate.Decide(ctx, "alice", "alice", uncertain.ID, actiongate.Decision{Revision: uncertain.Revision, Digest: uncertain.Digest, Request: "uncertain-owner-decision", Approve: true}, time.Now())
	if e != nil {
		t.Fatal(e)
	}
	claimed, e = gate.Claim(ctx, "alice", uncertain.ID, "connector", time.Now())
	if e != nil || claimed == nil {
		t.Fatal(claimed, e)
	}
	executeApprovedConnector(ctx, gate, dispatcher, *claimed)
	completed, e = gate.Get(ctx, "alice", uncertain.ID)
	if e != nil || completed.State != "uncertain" || !completed.RemoteStarted || len(sent) != 4 {
		t.Fatal("lost unknown provider outcome", completed, e, len(sent))
	}
	if _, e = db.Exec(`INSERT INTO connector_rule_setting VALUES('org','alice',$1,'send','off')`, pluginconfig.FallbackEmailName); e != nil {
		t.Fatal(e)
	}
	if _, e = dispatcher.AdmitAndDispatch(uncertainCtx, sessionmcp.Identity{UserID: "alice", SessionID: "pa-session"}, source, "send_email", uncertainArgs, sessionmcp.AgentPurpose); e == nil {
		t.Fatal("off native send admitted")
	}
	if len(sent) != 4 {
		t.Fatal("off contacted provider")
	}

	if w := call("PUT", fallbackEmailConfigPath, "admin", `{"enabled":false}`); w.Code != 200 {
		t.Fatal(w.Code, w.Body)
	}
	if w := call("GET", connectorListPath, "alice", ""); strings.Contains(w.Body.String(), pluginconfig.FallbackEmailName) {
		t.Fatal("disabled connector advertised", w.Body)
	}
	catalog, e := dispatcher.SearchCatalog(ctx, sessionmcp.Identity{UserID: "alice", SessionID: "pa-session"})
	if e != nil {
		t.Fatal(e)
	}
	raw, _ := json.Marshal(catalog)
	if strings.Contains(string(raw), "send_email") {
		t.Fatal("disabled mail tool advertised")
	}
	t.Log("SQL/MCP/HTTP: two session consumers share sender and receipts; admin key encrypted and hidden; disabled catalog empty; attachment path escape denied. This is not a real runner or cross-machine sandbox test.")
}

func TestFallbackEmailAttachmentsBoundedAndScoped(t *testing.T) {
	root := t.TempDir()
	sid := "owned"
	directory := filepath.Join(root, sid, "workspace")
	if e := os.MkdirAll(directory, 0700); e != nil {
		t.Fatal(e)
	}
	large, e := os.Create(filepath.Join(directory, "too-large"))
	if e != nil {
		t.Fatal(e)
	}
	if e = large.Truncate(pluginconfig.EmailAttachmentLimit + 1); e != nil {
		t.Fatal(e)
	}
	_ = large.Close()
	if e = os.WriteFile(filepath.Join(directory, "report.txt"), []byte("owned report"), 0600); e != nil {
		t.Fatal(e)
	}
	files := &WorkspaceFileHandlers{Resolver: workspace.NewResolver(root)}
	read := fallbackEmailAttachmentReader(files)
	id := sessionmcp.Identity{UserID: "alice", SessionID: sid}
	if content, e := read(context.Background(), id, "/root/智能助手工作空间/owned/report.txt"); e != nil || string(content) != "owned report" {
		t.Fatal("absolute session alias unreadable", string(content), e)
	}
	if _, e := read(context.Background(), id, "/root/智能助手工作空间/other/report.txt"); e == nil {
		t.Fatal("other session alias accepted")
	}
	if _, e = read(context.Background(), id, "too-large"); e == nil {
		t.Fatal("oversized attachment accepted")
	}
	if e = os.Symlink(filepath.Join(root, "other-session"), filepath.Join(directory, "escape")); e != nil {
		t.Fatal(e)
	}
	if _, e = read(context.Background(), id, "escape/private.txt"); e == nil {
		t.Fatal("attachment followed symlink outside session")
	}
	files.DaemonSession = func(_ context.Context, session, owner string) (DaemonFileDelegate, bool, error) {
		if session != sid || owner != "alice" {
			t.Fatalf("swapped session/owner: %s %s", session, owner)
		}
		return nil, true, ErrDaemonDelegateUnavailable
	}
	if _, e = read(context.Background(), id, "too-large"); e != ErrDaemonDelegateUnavailable {
		t.Fatal("remote failure fell through to host path", e)
	}
}

type emailBSSFiles struct {
	bsspb.FileServiceClient
	t     *testing.T
	reads int
}

func (c *emailBSSFiles) Stat(_ context.Context, r *bsspb.StatRequest, _ ...grpc.CallOption) (*bsspb.StatResponse, error) {
	if r.ContainerId != "cold-files" || r.WorkspaceRoot != "/root/project" {
		c.t.Fatalf("lost BSS scope: %+v", r)
	}
	return &bsspb.StatResponse{Exists: true, IsDir: r.Path == "/root/project", SizeBytes: 6}, nil
}
func (c *emailBSSFiles) List(context.Context, *bsspb.ListRequest, ...grpc.CallOption) (*bsspb.ListResponse, error) {
	return &bsspb.ListResponse{Entries: []*bsspb.FileEntry{{Name: "report.txt"}}}, nil
}
func (c *emailBSSFiles) ReadWorkspaceFile(_ context.Context, r *bsspb.ReadFileRequest, _ ...grpc.CallOption) (grpc.ServerStreamingClient[bsspb.ReadFileChunk], error) {
	if r.ContainerId != "cold-files" || r.Path != "/root/project/report.txt" || r.WorkspaceRoot != "/root/project" {
		c.t.Fatalf("lost BSS read boundary: %+v", r)
	}
	c.reads++
	return &emailBSSRead{}, nil
}

type emailBSSRead struct {
	grpc.ClientStream
	sent bool
}

func (s *emailBSSRead) Recv() (*bsspb.ReadFileChunk, error) {
	if s.sent {
		return nil, io.EOF
	}
	s.sent = true
	return &bsspb.ReadFileChunk{Data: []byte("report")}, nil
}
func TestFallbackEmailBSSListedAbsoluteAttachmentKeepsScope(t *testing.T) {
	ctx := context.Background()
	client := &emailBSSFiles{t: t}
	delegate := &bssWorkspaceFiles{client: client, lifecycle: &coldFileLifecycle{}, root: "/root/project", ownerID: "alice", userID: "oauth-alice"}
	files := &WorkspaceFileHandlers{DaemonSession: func(_ context.Context, sid, owner string) (DaemonFileDelegate, bool, error) {
		if sid != "session" || owner != "alice" {
			return nil, true, pluginconfig.ErrForbidden
		}
		return delegate, true, nil
	}}
	listed, e := delegate.ListDir(ctx, ".")
	if e != nil || len(listed) != 1 {
		t.Fatal(listed, e)
	}
	reader := fallbackEmailAttachmentReader(files)
	id := sessionmcp.Identity{UserID: "alice", SessionID: "session"}
	content, e := reader(ctx, id, listed[0].Path)
	if e != nil || string(content) != "report" {
		t.Fatal("BSS absolute list result unreadable", listed, content, e)
	}
	for _, name := range []string{"/root/private.txt", "/etc/passwd", "../other/report.txt", "/root/project/../other/report.txt"} {
		if _, e = reader(ctx, id, name); e == nil {
			t.Fatal("BSS path escaped existing confinement", name)
		}
	}
	if _, e = reader(ctx, sessionmcp.Identity{UserID: "bob", SessionID: "session"}, listed[0].Path); e == nil {
		t.Fatal("attachment borrowed another owner")
	}
	if client.reads != 1 {
		t.Fatal("denied path reached BSS read RPC", client.reads)
	}
}
