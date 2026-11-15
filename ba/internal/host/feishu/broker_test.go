package feishu

import (
	"context"
	"database/sql"
	"encoding/json"
	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
	_ "modernc.org/sqlite"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

func setup(t *testing.T) (*Broker, pluginconfig.Identity) {
	t.Helper()
	dir := t.TempDir()
	db, e := sql.Open("sqlite", filepath.Join(dir, "state.db"))
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { db.Close() })
	for _, q := range []string{`CREATE TABLE users(id TEXT,org_id TEXT)`, `INSERT INTO users VALUES('alice','org'),('bob','org')`, `CREATE TABLE plugin_configuration(org_id TEXT,owner_id TEXT,plugin_id TEXT,scope TEXT,ciphertext TEXT,revision BIGINT,status TEXT,PRIMARY KEY(org_id,owner_id,plugin_id,scope))`, `CREATE TABLE connector_connection(owner_id TEXT,connector_id TEXT,org_id TEXT,package_digest TEXT,config_revision BIGINT,revision BIGINT,status TEXT,state_ciphertext TEXT,account_label TEXT,verified_at TEXT,PRIMARY KEY(owner_id,connector_id))`} {
		if _, e = db.Exec(q); e != nil {
			t.Fatal(e)
		}
	}
	store, e := pluginconfig.New(context.Background(), db, filepath.Join(dir, "keys"), filepath.Join(dir, "control"))
	if e != nil {
		t.Fatal(e)
	}
	return NewBroker(store, nil), pluginconfig.Identity{OrgID: "org", UserID: "alice"}
}
func fakeSW(t *testing.T, b *Broker, handler func(http.ResponseWriter, *http.Request)) {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer sk-blade-v3-alice" {
			t.Error("missing caller PAT")
		}
		if handler != nil {
			handler(w, r)
			return
		}
		if r.URL.Path == "/v1/feishu/catalog" {
			w.Write([]byte(`{"provider":"feishu","capabilities":[],"permissions":[]}`))
			return
		}
		w.Write([]byte(`{"connection_id":"sw-alice","connected":true,"phase":"ready","label":"Alice bot","selected_capabilities":["bot_send"],"capabilities":[{"id":"bot_send","status":"available"}],"user_authorized":false,"delivery_bound":true}`))
	}))
	t.Cleanup(server.Close)
	b.SuperWork = NewSuperWorkClient(server.URL)
}
func enable(t *testing.T, b *Broker, id pluginconfig.Identity) {
	t.Helper()
	ctx := context.Background()
	if _, e := b.Authorize(ctx, id, "auth:digest", "sk-blade-v3-alice", Action{Action: "app", Capabilities: []string{"bot_send"}}); e != nil {
		t.Fatal(e)
	}
	if _, e := b.Authorize(ctx, id, "auth:digest", "", Action{Action: "finish"}); e != nil {
		t.Fatal(e)
	}
}
func TestSWCredentialsStayAtSWAndPATEncrypted(t *testing.T) {
	b, id := setup(t)
	fakeSW(t, b, nil)
	enable(t, b, id)
	ctx := context.Background()
	view, e := b.View(ctx, id, "")
	if e != nil || view["enabled"] != true {
		t.Fatal(view, e)
	}
	raw, _ := json.Marshal(view)
	if strings.Contains(string(raw), "sk-blade") {
		t.Fatal("PAT leaked")
	}
	_, state, e := b.Read(ctx, id)
	if e != nil || state.ConnectionID != "sw-alice" {
		t.Fatal(state, e)
	}
	data, _ := json.Marshal(state)
	if strings.Contains(string(data), "app_secret") || strings.Contains(string(data), "refresh_token") {
		t.Fatal("platform credentials retained")
	}
	var encrypted string
	if e = b.Store.DB.QueryRow(`SELECT state_ciphertext FROM connector_connection WHERE owner_id='alice'`).Scan(&encrypted); e != nil {
		t.Fatal(e)
	}
	if strings.Contains(encrypted, "sk-blade") {
		t.Fatal("PAT stored in plaintext")
	}
	if _, _, _, _, e = b.Routing(ctx, pluginconfig.Identity{OrgID: "org", UserID: "bob"}, false); e == nil {
		t.Fatal("cross user binding")
	}
	if _, _, _, _, e = b.Routing(ctx, pluginconfig.Identity{OrgID: "other", UserID: "alice"}, false); e == nil {
		t.Fatal("cross tenant binding")
	}
	rebuilt := NewBroker(b.Store, b.SuperWork)
	if _, _, connection, _, e := rebuilt.Routing(ctx, id, false); e != nil || connection != "sw-alice" {
		t.Fatal("restart lost binding", e)
	}
}
func TestDisconnectOnlyDisablesBAAndExplicitFinishReenables(t *testing.T) {
	b, id := setup(t)
	var mutations atomic.Int32
	fakeSW(t, b, func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "DELETE" || strings.Contains(r.URL.Path, "disconnect") {
			mutations.Add(1)
		}
		w.Write([]byte(`{"connection_id":"sw-alice","connected":true,"phase":"ready"}`))
	})
	enable(t, b, id)
	ctx := context.Background()
	if e := b.Disconnect(ctx, id); e != nil {
		t.Fatal(e)
	}
	_, state, _ := b.Read(ctx, id)
	if state.Enabled || state.ConnectionID != "sw-alice" || state.PAT == "" || mutations.Load() != 0 {
		t.Fatal("SW binding deleted", state)
	}
	if _, _, _, _, e := b.Routing(ctx, id, false); e == nil {
		t.Fatal("disabled binding admitted")
	}
	if _, e := b.Authorize(ctx, id, "auth:digest", "", Action{Action: "poll"}); e != nil {
		t.Fatal(e)
	}
	_, state, _ = b.Read(ctx, id)
	if state.Enabled {
		t.Fatal("poll resurrected disabled binding")
	}
	if _, e := b.Authorize(ctx, id, "auth:digest", "", Action{Action: "finish"}); e != nil {
		t.Fatal(e)
	}
	if _, _, _, _, e := b.Routing(ctx, id, false); e != nil {
		t.Fatal(e)
	}
}
func TestLateAuthorizationCannotUndoDisable(t *testing.T) {
	b, id := setup(t)
	fakeSW(t, b, nil)
	enable(t, b, id)
	entered, release := make(chan struct{}), make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(entered)
		<-release
		w.Write([]byte(`{"connection_id":"sw-alice","connected":true,"phase":"ready"}`))
	}))
	defer server.Close()
	b.SuperWork = NewSuperWorkClient(server.URL)
	result := make(chan error, 1)
	go func() {
		_, e := b.Authorize(context.Background(), id, "auth:digest", "", Action{Action: "finish"})
		result <- e
	}()
	<-entered
	if e := b.Disconnect(context.Background(), id); e != nil {
		t.Fatal(e)
	}
	close(release)
	if e := <-result; e == nil {
		t.Fatal("late finish resurrected binding")
	}
	_, state, _ := b.Read(context.Background(), id)
	if state.Enabled {
		t.Fatal("binding enabled")
	}
}
func TestPartialAuthorizationAndFailuresDoNotEraseEnabledCapabilities(t *testing.T) {
	b, id := setup(t)
	fakeSW(t, b, nil)
	enable(t, b, id)
	var fail atomic.Bool
	fakeSW(t, b, func(w http.ResponseWriter, r *http.Request) {
		if fail.Load() {
			w.WriteHeader(503)
			w.Write([]byte(`{"detail":"secret upstream","trace_id":"trace-123"}`))
			return
		}
		w.Write([]byte(`{"connection_id":"sw-alice","connected":true,"phase":"app_ready","error":{"code":"USER_AUTH_REQUIRED"},"capabilities":[{"id":"bot_send","status":"available"},{"id":"user_search","status":"user_auth_required"}]}`))
	})
	ctx := context.Background()
	view, e := b.Authorize(ctx, id, "auth:digest", "", Action{Action: "user", Capabilities: []string{"bot_send", "user_search"}})
	if e != nil || view["enabled"] != true {
		t.Fatal(view, e)
	}
	fail.Store(true)
	if _, e = b.Authorize(ctx, id, "auth:digest", "", Action{Action: "check"}); e == nil || strings.Contains(e.Error(), "secret") {
		t.Fatal(e)
	}
	_, state, _ := b.Read(ctx, id)
	if !state.Enabled || state.PAT == "" {
		t.Fatal("failure erased existing binding")
	}
	if e = b.CheckTool(ctx, id, "message_send", map[string]any{"identity": "user"}); e == nil {
		t.Fatal("silent user-send fallback")
	}
	if e = b.CheckTool(ctx, id, "contacts_search", nil); e == nil {
		t.Fatal("unselected capability admitted")
	}
}
func TestCatalogDoesNotCreateConnectionAndRejectsSessionTokens(t *testing.T) {
	b, id := setup(t)
	var creates atomic.Int32
	fakeSW(t, b, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" {
			creates.Add(1)
		}
		w.Write([]byte(`{"capabilities":[],"permissions":[]}`))
	})
	v, e := b.View(context.Background(), id, "sk-blade-v3-alice")
	if e != nil || v["enabled"] != false || creates.Load() != 0 {
		t.Fatal(v, e)
	}
	if _, e = b.View(context.Background(), id, "ordinary-session-token"); e == nil {
		t.Fatal("non PAT accepted")
	}
}

func TestToolCapabilitySelectionUsesIdentityAndChatType(t *testing.T) {
	b, id := setup(t)
	fakeSW(t, b, nil)
	enable(t, b, id)
	ctx := context.Background()
	c, s, e := b.Read(ctx, id)
	if e != nil {
		t.Fatal(e)
	}
	s.Capabilities = []string{"bot_send", "bot_receive_at", "user_read_p2p"}
	if e = b.Save(ctx, id, c, s, ""); e != nil {
		t.Fatal(e)
	}
	for _, tc := range []struct {
		tool    string
		args    map[string]any
		allowed bool
	}{
		{"messages_search", map[string]any{"identity": "bot"}, true},
		{"messages_search", map[string]any{"identity": "user"}, true},
		{"messages_get", map[string]any{"chat_type": "p2p"}, true},
		{"messages_list", map[string]any{"chat_type": "group"}, true},
		{"messages_get", map[string]any{}, false},
		{"message_resource_download", map[string]any{"identity": "bot"}, true},
		{"message_resource_download", map[string]any{"chat_type": "p2p"}, true},
		{"message_resource_download", map[string]any{"chat_type": "group"}, true},
		{"operations_get", map[string]any{"operation_id": "op"}, true},
	} {
		if e = b.CheckTool(ctx, id, tc.tool, tc.args); (e == nil) != tc.allowed {
			t.Errorf("%s %v allowed=%v: %v", tc.tool, tc.args, tc.allowed, e)
		}
	}
}

func TestSWDeletedConnectionCanBeReconnectedWithoutDeletingAnythingElse(t *testing.T) {
	b, id := setup(t)
	fakeSW(t, b, nil)
	enable(t, b, id)
	fakeSW(t, b, func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "GET" && r.URL.Path == "/v1/connections/sw-alice" {
			w.WriteHeader(404)
			w.Write([]byte(`{"trace_id":"deleted-trace"}`))
			return
		}
		if r.URL.Path == "/v1/feishu/catalog" {
			w.Write([]byte(`{"provider":"feishu","capabilities":[],"permissions":[]}`))
			return
		}
		w.Write([]byte(`{"connection_id":"new-connection","phase":"ready","connected":true}`))
	})
	ctx := context.Background()
	view, e := b.View(ctx, id, "")
	if e != nil || view["enabled"] != false || view["error"] == nil {
		t.Fatal(view, e)
	}
	_, state, _ := b.Read(ctx, id)
	if state.ConnectionID != "" || state.PAT == "" || state.Enabled {
		t.Fatal("deleted SW binding retained", state)
	}
	if _, e = b.Authorize(ctx, id, "auth:digest", "", Action{Action: "app"}); e != nil {
		t.Fatal("cannot create replacement", e)
	}
	if _, e = b.Authorize(ctx, id, "auth:digest", "", Action{Action: "finish"}); e != nil {
		t.Fatal("cannot enable replacement", e)
	}
	_, _, connection, _, e := b.Routing(ctx, id, false)
	if e != nil || connection != "new-connection" {
		t.Fatal(connection, e)
	}
}

func TestAuthorizationPreparationDoesNotChangeEnabledExecutionCapabilities(t *testing.T) {
	for _, action := range []string{"plan", "app", "user", "poll", "cancel", "check", "bind"} {
		t.Run(action, func(t *testing.T) {
			b, id := setup(t)
			fakeSW(t, b, nil)
			enable(t, b, id)
			fakeSW(t, b, func(w http.ResponseWriter, r *http.Request) {
				if action == "plan" || action == "app" || action == "user" {
					var input struct {
						Capabilities []string `json:"capabilities"`
					}
					if err := json.NewDecoder(r.Body).Decode(&input); err != nil || len(input.Capabilities) != 1 || (input.Capabilities[0] != "user_search" && strings.HasSuffix(r.URL.Path, "/authorization-plans") && input.Capabilities[0] != "bot_send") {
						t.Error("draft capabilities were not forwarded to SW", input, err)
					}
				}
				w.Write([]byte(`{"connection_id":"sw-alice","connected":true,"phase":"ready","selected_capabilities":["user_search"]}`))
			})
			ctx := context.Background()
			view, err := b.Authorize(ctx, id, "auth:digest", "", Action{Action: action, Capabilities: []string{"user_search"}, PushURL: "https://pa.example/api/push/private"})
			if err != nil || view["enabled"] != true {
				t.Fatal(view, err)
			}
			// Read a fresh broker to verify persisted authority, then exercise both
			// an existing operation and the capability only selected in the draft.
			rebuilt := NewBroker(b.Store, b.SuperWork)
			_, state, err := rebuilt.Read(ctx, id)
			if err != nil || !state.Enabled || len(state.Capabilities) != 1 || state.Capabilities[0] != "bot_send" {
				t.Fatal("preparation changed execution authority", state, err)
			}
			if err := rebuilt.CheckTool(ctx, id, "message_send", nil); err != nil {
				t.Fatal("preparation revoked an enabled operation", err)
			}
			if err := rebuilt.CheckTool(ctx, id, "messages_search", map[string]any{"identity": "user"}); err != nil {
				t.Fatal("selection incorrectly blocked a permitted operation", err)
			}
			if _, err := rebuilt.Authorize(ctx, id, "auth:digest", "", Action{Action: "finish", Capabilities: []string{"user_search"}}); err != nil {
				t.Fatal(err)
			}
			if err := rebuilt.CheckTool(ctx, id, "messages_search", map[string]any{"identity": "user"}); err != nil {
				t.Fatal("explicit finish did not apply selection", err)
			}
			if err := rebuilt.CheckTool(ctx, id, "message_send", nil); err != nil {
				t.Fatal("deselection incorrectly blocked a tool", err)
			}
		})
	}
}

func TestInitialAuthorizationCommitsSWSelectionOnlyOnFinish(t *testing.T) {
	b, id := setup(t)
	fakeSW(t, b, nil)
	ctx := context.Background()
	if _, err := b.Authorize(ctx, id, "auth:digest", "sk-blade-v3-alice", Action{Action: "app"}); err != nil {
		t.Fatal(err)
	}
	_, state, err := b.Read(ctx, id)
	if err != nil || state.Enabled || len(state.Capabilities) != 0 {
		t.Fatal("SW draft selection became BA execution authority before finish", state, err)
	}
	if _, err := b.Authorize(ctx, id, "auth:digest", "", Action{Action: "finish"}); err != nil {
		t.Fatal(err)
	}
	if err := b.CheckTool(ctx, id, "message_send", nil); err != nil {
		t.Fatal("finish did not commit SW default selection", err)
	}
	// A preparation request must also leave an explicitly empty stored selection
	// empty; a SW response must not restore capabilities through a default fallback.
	c, state, err := b.Read(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	state.Capabilities = []string{}
	if err := b.Save(ctx, id, c, state, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := b.Authorize(ctx, id, "auth:digest", "", Action{Action: "check"}); err != nil {
		t.Fatal(err)
	}
	if err := b.CheckTool(ctx, id, "message_send", nil); err != nil {
		t.Fatal("empty selection incorrectly blocked a permitted operation", err)
	}
}

func TestLateFailedFinishReflectsConcurrentDisable(t *testing.T) {
	b, id := setup(t)
	fakeSW(t, b, nil)
	enable(t, b, id)
	entered, release := make(chan struct{}), make(chan struct{})
	fakeSW(t, b, func(w http.ResponseWriter, r *http.Request) {
		close(entered)
		<-release
		_ = json.NewEncoder(w).Encode(map[string]any{"connection_id": "sw-alice", "connected": true, "phase": "ready", "error": map[string]any{"code": "PLATFORM_IDENTITY_MISMATCH"}})
	})
	views, errors := make(chan View, 1), make(chan error, 1)
	go func() {
		view, err := b.Authorize(context.Background(), id, "auth:digest", "", Action{Action: "finish"})
		views <- view
		errors <- err
	}()
	<-entered
	if err := b.Disconnect(context.Background(), id); err != nil {
		t.Fatal(err)
	}
	close(release)
	view, err := <-views, <-errors
	if err != nil || view["enabled"] != false || view["error"] == nil {
		t.Fatal("late failed finish returned stale local enablement", view, err)
	}
	if _, _, _, _, err := b.Routing(context.Background(), id, false); err == nil {
		t.Fatal("late failed finish revived a disabled binding")
	}
}

func TestFailedFinishPreservesLocalBindingAndCanRetry(t *testing.T) {
	for _, enabled := range []bool{true, false} {
		for _, explicit := range []bool{true, false} {
			name := map[bool]string{true: "enabled", false: "disabled"}[enabled] + "/" + map[bool]string{true: "explicit", false: "sw-selection"}[explicit]
			t.Run(name, func(t *testing.T) {
				b, id := setup(t)
				fakeSW(t, b, nil)
				enable(t, b, id)
				ctx := context.Background()
				if !enabled {
					if err := b.Disconnect(ctx, id); err != nil {
						t.Fatal(err)
					}
				}
				var failed atomic.Bool
				failed.Store(true)
				fakeSW(t, b, func(w http.ResponseWriter, r *http.Request) {
					result := map[string]any{"connection_id": "sw-alice", "connected": true, "phase": "ready", "selected_capabilities": []string{"user_search"}, "error": nil}
					if failed.Load() {
						result["error"] = map[string]any{"code": "PLATFORM_IDENTITY_MISMATCH", "message": "当前扫码账号不匹配", "trace_id": "failed-finish"}
					}
					_ = json.NewEncoder(w).Encode(result)
				})
				before, _, err := b.Read(ctx, id)
				if err != nil {
					t.Fatal(err)
				}
				targetEnabled := !enabled
				action := Action{Action: "finish", Enable: &targetEnabled}
				if explicit {
					action.Capabilities = []string{"user_search"}
				}
				view, err := b.Authorize(ctx, id, "auth:digest", "", action)
				if err != nil || view["enabled"] != enabled || view["error"] == nil || view["connected"] != true {
					t.Fatal("failed finish did not preserve its SW outcome and local enablement", view, err)
				}
				// SW's returned selection is intentionally not rewritten: the remote
				// action may have changed it. Persisted BA authority stays independent.
				selected, _ := view["selected_capabilities"].([]any)
				if len(selected) != 1 || selected[0] != "user_search" {
					t.Fatal("SW outcome was replaced with a pretend rollback", view)
				}
				rebuilt := NewBroker(b.Store, b.SuperWork)
				after, state, err := rebuilt.Read(ctx, id)
				if err != nil || after.Revision != before.Revision || state.Enabled != enabled || state.PAT != "sk-blade-v3-alice" || state.ConnectionID != "sw-alice" || len(state.Capabilities) != 1 || state.Capabilities[0] != "bot_send" {
					t.Fatal("failed finish committed local execution authority", state, err)
				}
				if err := rebuilt.CheckTool(ctx, id, "message_send", nil); (err == nil) != enabled {
					t.Fatal("failed finish changed an existing tool's admission", err)
				}
				if err := rebuilt.CheckTool(ctx, id, "messages_search", map[string]any{"identity": "user"}); (err == nil) != enabled {
					t.Fatal("failed finish changed connection admission", err)
				}
				failed.Store(false)
				view, err = rebuilt.Authorize(ctx, id, "auth:digest", "", action)
				if err != nil || view["error"] != nil || view["enabled"] != targetEnabled {
					t.Fatal("explicit completion could not safely retry", view, err)
				}
				_, state, err = rebuilt.Read(ctx, id)
				if err != nil || state.Enabled != targetEnabled || len(state.Capabilities) != 1 || state.Capabilities[0] != "user_search" {
					t.Fatal("successful retry did not commit the explicit completion", state, err)
				}
			})
		}
	}
}

func TestPublicBindingRefreshesFromSWWithoutExposingPrivateState(t *testing.T) {
	b, id := setup(t)
	fakeSW(t, b, nil)
	enable(t, b, id)
	ctx := context.Background()
	// An enabled pre-upgrade state has no app ID; metadata reads must be local
	// and must not disable otherwise valid tool execution.
	b.SuperWork = NewSuperWorkClient("http://unreachable.invalid")
	binding, err := b.PublicBinding(ctx, id)
	if err != nil || binding.ConnectionID != "sw-alice" || binding.AppID != "" {
		t.Fatal(binding, err)
	}
	if err = b.CheckTool(ctx, id, "message_send", nil); err != nil {
		t.Fatal("legacy binding blocked", err)
	}
	for _, method := range []string{"view", "check", "finish", "diagnostics"} {
		t.Run(method, func(t *testing.T) {
			app := "app-" + method
			fakeSW(t, b, func(w http.ResponseWriter, r *http.Request) {
				view := map[string]any{"connection_id": "sw-alice", "app_id": app, "label": "Robot " + method, "connected": true, "pat": "must-not-project", "app_secret": "must-not-project"}
				if method == "diagnostics" {
					_ = json.NewEncoder(w).Encode(map[string]any{"connection": view})
				} else {
					_ = json.NewEncoder(w).Encode(view)
				}
			})
			var err error
			switch method {
			case "view":
				_, err = b.View(ctx, id, "")
			case "diagnostics":
				_, err = b.Diagnostics(ctx, id, "")
			default:
				_, err = b.Authorize(ctx, id, "auth:digest", "", Action{Action: method})
			}
			if err != nil {
				t.Fatal(err)
			}
			// A fresh broker exercises the persisted snapshot, without another SW call.
			rebuilt := NewBroker(b.Store, nil)
			binding, err := rebuilt.PublicBinding(ctx, id)
			if err != nil || binding.AppID != app || binding.AccountLabel != "Robot "+method {
				t.Fatal(binding, err)
			}
			raw, _ := json.Marshal(binding)
			var public map[string]any
			_ = json.Unmarshal(raw, &public)
			if len(public) != 3 || strings.Contains(string(raw), "sk-blade") || strings.Contains(string(raw), "must-not-project") {
				t.Fatal("private binding data exposed", string(raw))
			}
			if _, err = rebuilt.PublicBinding(ctx, pluginconfig.Identity{OrgID: "other", UserID: "alice"}); err == nil {
				t.Fatal("foreign binding exposed")
			}
		})
	}
	// A plan has no app identity; it must not erase the cached current identity.
	fakeSW(t, b, func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(`{"connection_id":"sw-alice","capabilities":[]}`))
	})
	if _, err = b.Authorize(ctx, id, "auth:digest", "", Action{Action: "plan"}); err != nil {
		t.Fatal(err)
	}
	binding, err = b.PublicBinding(ctx, id)
	if err != nil || binding.AppID != "app-diagnostics" {
		t.Fatal("plan erased identity", binding, err)
	}
}

func TestCatalogAuthorizationKeepsLocalExecutionSelectionUntilExplicitFinish(t *testing.T) {
	b, id := setup(t)
	fakeSW(t, b, nil)
	enable(t, b, id)
	ctx := context.Background()
	fakeSW(t, b, func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"connection_id": "sw-alice", "app_id": "app-current", "connected": true, "phase": "ready", "catalog_revision": "work-v2", "operations": []any{map[string]any{"id": "docs_get", "tool_name": "docs_get", "capability_id": "docs_read"}}, "current_step": map[string]any{"id": "user", "action": "poll", "state": "waiting", "message": "继续授权"}, "selected_capabilities": []string{"bot_send", "docs_read"}})
	})
	noEnable := false
	for _, a := range []Action{{Action: "authorize", Capabilities: []string{"bot_send", "docs_read"}}, {Action: "permissions"}, {Action: "poll"}, {Action: "check"}} {
		if _, err := b.Authorize(ctx, id, "auth:digest", "", a); err != nil {
			t.Fatal(err)
		}
		if err := b.CheckTool(ctx, id, "docs_get", nil); err != nil {
			t.Fatal("selection incorrectly blocked a catalog operation", err)
		}
		if err := b.CheckTool(ctx, id, "message_send", nil); err != nil {
			t.Fatal("existing capability lost", err)
		}
	}
	tools, err := b.Tools(ctx, id)
	if err != nil || len(tools) != len(legacyTools)+1 {
		t.Fatal(tools, err)
	}
	if _, err = b.Authorize(ctx, id, "auth:digest", "", Action{Action: "finish", Capabilities: []string{"bot_send", "docs_read"}}); err != nil {
		t.Fatal(err)
	}
	if err = b.CheckTool(ctx, id, "docs_get", nil); err != nil {
		t.Fatal(err)
	}
	if err = b.CheckTool(ctx, id, "undeclared_tool", nil); err == nil {
		t.Fatal("unknown tool bypassed directory")
	}
	if err = b.Disconnect(ctx, id); err != nil {
		t.Fatal(err)
	}
	if _, err = b.Authorize(ctx, id, "auth:digest", "", Action{Action: "finish", Enable: &noEnable, Capabilities: []string{"bot_send", "docs_read"}}); err != nil {
		t.Fatal(err)
	}
	if _, _, _, _, err = b.Routing(ctx, id, false); err == nil {
		t.Fatal("adding capability resurrected disabled BA")
	}
	_, state, err := b.Read(ctx, id)
	if err != nil || state.Enabled || len(state.Capabilities) != 2 || state.PAT != "sk-blade-v3-alice" {
		t.Fatal(state, err)
	}
	yesEnable := true
	if _, err = b.Authorize(ctx, id, "auth:digest", "", Action{Action: "finish", Enable: &yesEnable}); err != nil {
		t.Fatal(err)
	}
	if err = b.CheckTool(ctx, id, "docs_get", nil); err != nil {
		t.Fatal("explicit reenable failed", err)
	}
}

func TestPauseAndResumeOnlyChangeSWSubscription(t *testing.T) {
	b, id := setup(t)
	fakeSW(t, b, nil)
	enable(t, b, id)
	ctx := context.Background()
	for _, enabled := range []bool{true, false} {
		if !enabled {
			if err := b.Disconnect(ctx, id); err != nil {
				t.Fatal(err)
			}
		}
		for _, action := range []string{"pause", "resume"} {
			fakeSW(t, b, func(w http.ResponseWriter, r *http.Request) {
				var body map[string]any
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Fatal(err)
				}
				if r.Method != "PATCH" || r.URL.Path != "/v1/subscriptions/sw-alice" || body["enabled"] != (action == "resume") || len(body) != 1 {
					t.Error("subscription route/body", r.Method, r.URL.Path, body)
				}
				w.Write([]byte(`{"connection_id":"sw-alice","connected":true,"phase":"ready"}`))
			})
			view, err := b.Authorize(ctx, id, "auth:digest", "", Action{Action: action})
			if err != nil || view["enabled"] != enabled {
				t.Fatal("subscription action changed BA enablement", view, err)
			}
			_, state, err := b.Read(ctx, id)
			if err != nil || state.Enabled != enabled || state.PAT != "sk-blade-v3-alice" || len(state.Capabilities) != 1 || state.Capabilities[0] != "bot_send" {
				t.Fatal(state, err)
			}
		}
	}
}
