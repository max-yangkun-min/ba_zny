package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/blade-hq/blade-agent/ba/internal/pluginhost"
	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
)

func TestPluginConfigHTTPAuthorityAndSecretRedaction(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	for _, statement := range []string{`CREATE TABLE plugin_installation(org_id TEXT,owner_id TEXT,plugin_id TEXT,digest TEXT,package_root TEXT,PRIMARY KEY(org_id,owner_id,plugin_id))`, `INSERT INTO plugin_installation VALUES('','alice','demo','digest','/prepared')`, `CREATE TABLE users(id TEXT,org_id TEXT)`, `INSERT INTO users VALUES('admin','org'),('alice','org'),('bob','org')`, `CREATE TABLE sessions(id TEXT,user_id TEXT)`, `INSERT INTO sessions VALUES('admin-session','admin'),('alice-session','alice'),('bob-session','bob')`, `CREATE TABLE user_admins(user_id TEXT,source TEXT)`, `CREATE TABLE connector_connection(owner_id TEXT,connector_id TEXT,org_id TEXT,package_digest TEXT,config_revision BIGINT,revision BIGINT,status TEXT,state_ciphertext TEXT,account_label TEXT,verified_at TEXT,PRIMARY KEY(owner_id,connector_id))`, `CREATE TABLE plugin_configuration(org_id TEXT,owner_id TEXT,plugin_id TEXT,scope TEXT,ciphertext TEXT,revision BIGINT,status TEXT,PRIMARY KEY(org_id,owner_id,plugin_id,scope))`} {
		if _, err = db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	dir := t.TempDir()
	root := filepath.Join(dir, "package")
	os.Mkdir(root, 0700)
	os.WriteFile(filepath.Join(root, "plugin.json"), []byte(`{"extensions":{"cn.com.bladeai.agent":{"config":{"schema":"./config.json","fields":{"key":{"scope":"global","secret":true,"env":"KEY"},"password":{"scope":"personal","secret":true}}}}}}`), 0600)
	os.WriteFile(filepath.Join(root, "config.json"), []byte(`{"type":"object","properties":{"key":{"type":"string"},"password":{"type":"string"}},"required":["key","password"]}`), 0600)
	python := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(map[string]string{"package": root})
	}))
	defer python.Close()
	store, err := pluginconfig.New(context.Background(), db, filepath.Join(dir, "secrets"), filepath.Join(dir, "control"))
	if err != nil {
		t.Fatal(err)
	}
	h := &pluginConfigHandler{store: store, database: db, admin: &sessionConsoleHandler{database: db}, python: python.URL, identity: func(_ context.Context, r *http.Request) (string, *bladeauth.Claims, error) {
		user := r.Header.Get("Test-User")
		yes := user == "admin"
		return user, &bladeauth.Claims{IsAdmin: &yes}, nil
	}}
	if _, err = db.Exec(`UPDATE users SET org_id=NULL WHERE id='alice'`); err != nil {
		t.Fatal(err)
	}
	h.organization = func(context.Context, *http.Request) (string, error) { return "org", nil }
	call := func(user, session, scope, method, body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, "/api/sessions/"+session+"/plugins/demo/config?scope="+scope, strings.NewReader(body))
		r.Header.Set("Test-User", user)
		r.SetPathValue("session_id", session)
		r.SetPathValue("name", "demo")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	if w := call("alice", "alice-session", "global", "GET", ""); w.Code != 403 {
		t.Fatal(w.Code, w.Body)
	}
	if w := call("alice", "alice-session", "global", "PUT", `{"set":[{"path":"/key","value":"shared-secret"}]}`); w.Code != 403 {
		t.Fatal(w.Code, w.Body)
	}
	if w := call("alice", "bob-session", "personal", "GET", ""); w.Code != 403 {
		t.Fatal(w.Code, w.Body)
	}
	if w := call("admin", "_account", "global", "GET", ""); w.Code != 403 {
		t.Fatal(w.Code, w.Body)
	}
	if w := call("admin", "admin-session", "global", "PUT", `{"set":[{"path":"/key","value":"shared-secret"}]}`); w.Code != 200 || strings.Contains(w.Body.String(), "shared-secret") {
		t.Fatal(w.Code, w.Body)
	}
	if w := call("alice", "_account", "personal", "PUT", `{"set":[{"path":"/password","value":"personal-secret"}]}`); w.Code != 200 || strings.Contains(w.Body.String(), "personal-secret") || strings.Contains(w.Body.String(), "shared-secret") {
		t.Fatal(w.Code, w.Body)
	}
	if w := call("alice", "alice-session", "personal", "PUT", `{"set":[{"path":"/key","value":"evil"}]}`); w.Code != 403 {
		t.Fatal(w.Code, w.Body)
	}
	if w := call("alice", "alice-session", "personal", "PUT", `{"set":[{"path":"/password","value":123}]}`); w.Code != 422 || strings.Contains(w.Body.String(), "123") {
		t.Fatal(w.Code, w.Body)
	}
	var installedOrg, installedRoot string
	if err = db.QueryRow(`SELECT org_id,package_root FROM plugin_installation WHERE owner_id='alice'`).Scan(&installedOrg, &installedRoot); err != nil || installedOrg != "org" || installedRoot != "/prepared" {
		t.Fatal("first-login installation lost", installedOrg, installedRoot, err)
	}
	h.organization = func(context.Context, *http.Request) (string, error) { return "new-org", nil }
	if w := call("admin", "admin-session", "global", "PUT", `{"set":[{"path":"/key","value":"new-secret"}]}`); w.Code != 200 {
		t.Fatal(w.Code, w.Body)
	}
	var revision int
	if err = db.QueryRow(`SELECT revision FROM plugin_configuration WHERE org_id='org' AND scope='global'`).Scan(&revision); err != nil || revision != 1 {
		t.Fatal("old organization modified", revision, err)
	}
	if _, err = db.Exec(`UPDATE users SET org_id='org' WHERE id='admin'`); err != nil {
		t.Fatal(err)
	}
	restarted := make(chan string, 1)
	host := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/restart" {
			restarted <- r.URL.Query().Get("key")
		}
		w.WriteHeader(http.StatusAccepted)
	}))
	defer host.Close()
	h.host = &pluginHostGateway{hostURL: host.URL, token: "token", client: host.Client()}
	r := httptest.NewRequest("POST", "/api/sessions/admin-session/plugins/demo/host", nil)
	r.Header.Set("Test-User", "admin")
	r.SetPathValue("session_id", "admin-session")
	r.SetPathValue("name", "demo")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 200 {
		t.Fatal(w.Code, w.Body)
	}
	if key := <-restarted; key != pluginhost.Key("new-org", "demo") {
		t.Fatal("old organization restarted", key)
	}
	h.host = nil
	h.organization = func(context.Context, *http.Request) (string, error) { return "", nil }
	if w := call("admin", "admin-session", "global", "GET", ""); w.Code != 409 {
		t.Fatal(w.Code, w.Body)
	}
	if err = os.WriteFile(filepath.Join(root, "plugin.json"), []byte(`{}`), 0600); err != nil {
		t.Fatal(err)
	}
	h.store = nil
	h.failure = pluginconfig.ErrRestore
	h.organization = func(context.Context, *http.Request) (string, error) {
		t.Fatal("config-free plugin queried organization")
		return "", nil
	}
	if _, err = db.Exec(`UPDATE users SET org_id=NULL WHERE id='alice'`); err != nil {
		t.Fatal(err)
	}
	if w := call("alice", "alice-session", "personal", "POST", ""); w.Code != 200 || !strings.Contains(w.Body.String(), `"state":"not_required"`) {
		t.Fatal(w.Code, w.Body)
	}

}

func TestPluginConfigConflictResponseRefreshesDialog(t *testing.T) {
	w := httptest.NewRecorder()
	configFailure(w, pluginconfig.ErrConflict)
	var body struct {
		Detail struct {
			Code string `json:"code"`
		} `json:"detail"`
	}
	if json.Unmarshal(w.Body.Bytes(), &body) != nil || w.Code != 409 || body.Detail.Code != "plugin_config_conflict" {
		t.Fatal(w.Code, w.Body)
	}
}

func TestPluginCatalogBindsFreshAccountPackagesToOrganization(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	for _, statement := range []string{
		`CREATE TABLE users(id TEXT, org_id TEXT)`,
		`INSERT INTO users VALUES('alice',NULL)`,
		`CREATE TABLE plugin_installation(org_id TEXT,owner_id TEXT,plugin_id TEXT,digest TEXT,package_root TEXT,PRIMARY KEY(org_id,owner_id,plugin_id))`,
	} {
		if _, err := db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	python := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, err := db.Exec(`INSERT INTO plugin_installation VALUES('','alice','demo','digest','/prepared')`); err != nil {
			t.Error(err)
		}
		json.NewEncoder(w).Encode(map[string]any{"plugins": []map[string]any{{"name": "demo"}}})
	}))
	defer python.Close()
	h := &pluginConfigHandler{database: db, python: python.URL,
		identity:     func(context.Context, *http.Request) (string, *bladeauth.Claims, error) { return "alice", nil, nil },
		organization: func(context.Context, *http.Request) (string, error) { return "org", nil },
	}
	w := httptest.NewRecorder()
	h.catalog(w, httptest.NewRequest("GET", "/api/plugins/catalog", nil))
	if w.Code != 200 {
		t.Fatal(w.Code, w.Body)
	}
	var org, root string
	if err := db.QueryRow(`SELECT org_id,package_root FROM plugin_installation WHERE owner_id='alice'`).Scan(&org, &root); err != nil || org != "org" || root != "/prepared" {
		t.Fatal("fresh Host package was not published to the verified organization", org, root, err)
	}
}

func TestBundledCatalogNeedsNoAccountStore(t *testing.T) {
	python := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(map[string]any{"complete": false, "plugins": []map[string]any{{"name": "official-doc-proofread"}}})
	}))
	defer python.Close()
	h := &pluginConfigHandler{python: python.URL,
		builtinPackages: sessionmcp.BuiltinPackages{"official-doc-proofread": {}},
		identity:        func(context.Context, *http.Request) (string, *bladeauth.Claims, error) { return "alice", nil, nil },
		organization: func(context.Context, *http.Request) (string, error) {
			t.Fatal("local-only catalog contacted the organization service")
			return "", nil
		},
	}
	w := httptest.NewRecorder()
	h.catalog(w, httptest.NewRequest("GET", "/api/plugins/catalog", nil))
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"auth_status":"ready"`) || !strings.Contains(w.Body.String(), `"complete":false`) {
		t.Fatal(w.Code, w.Body)
	}
}
