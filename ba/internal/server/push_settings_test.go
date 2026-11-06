package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/managedconnectors"
	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
)

func TestConnectorPushSettings(t *testing.T) {
	for _, provider := range []string{"feishu", "qq-mail", "netease-mail"} {
		t.Run(provider, func(t *testing.T) {
			f := managedFiles(t)
			root := filepath.Join(t.TempDir(), "connectors")
			if err := os.CopyFS(root, os.DirFS("../../../builtin/connectors")); err != nil {
				t.Fatal(err)
			}
			f.store.Local.BuiltinRoot = root
			name := "connector.builtin." + provider
			value := "30m"
			ack := false
			calls := 0
			faultStatus := 0
			credentials := 0
			sw := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls++
				if faultStatus != 0 {
					w.WriteHeader(faultStatus)
					w.Write([]byte(`{"detail":"secret failure"}`))
					return
				}
				if r.URL.Path != "/v1/connections/sw-alice/push-settings" || r.Header.Get("Authorization") != "Bearer sk-blade-v3-private" {
					t.Error("wrong upstream identity", r.URL.Path)
				}
				if r.Method == "PUT" {
					var changes map[string]any
					valid := json.NewDecoder(r.Body).Decode(&changes) == nil
					for key, v := range changes {
						if key == "ack_reaction" {
							_, ok := v.(bool)
							valid = valid && ok && provider == "feishu"
						} else {
							valid = valid && key == "group_digest" && v == "1h"
						}
					}
					if !valid {
						w.WriteHeader(400)
						w.Write([]byte(`{"detail":"secret upstream error"}`))
						return
					}
					if v, ok := changes["group_digest"].(string); ok {
						value = v
					}
					if v, ok := changes["ack_reaction"].(bool); ok {
						ack = v
					}
				}
				view := map[string]any{"connection_id": "sw-alice", "pat": "private-leak", "items": []any{map[string]any{"id": "group_digest", "description": "其他群消息", "default": "30m", "value": value, "next_push_at": nil, "private": "secret", "options": []any{map[string]any{"value": "1h", "label": "每小时汇总", "interval_seconds": 3600, "secret": "hidden"}}}}}
				if provider == "feishu" {
					view["ack_reaction"] = ack
					view["ack_reaction_available"] = false
				}
				json.NewEncoder(w).Encode(view)
			}))
			defer sw.Close()
			broker := &managedconnectors.Broker{ConnectorName: name, Store: f.config, SuperWork: managedconnectors.NewSuperWorkClient(sw.URL)}
			id := pluginconfig.Identity{OrgID: "org", UserID: "alice"}
			_, _, pkg, err := f.store.PackageFor(context.Background(), "alice", "org", name)
			if err != nil {
				t.Fatal(err)
			}
			c, err := f.config.BeginConnection(context.Background(), id, name, pkg.AuthorizationDigest, 0)
			if err != nil {
				t.Fatal(err)
			}
			s := &managedconnectors.State{}
			s.ConnectionID = "sw-alice"
			s.PAT = "sk-blade-v3-private"
			s.Enabled = true
			c.Status = "connected"
			if err = broker.Save(context.Background(), id, c, s, ""); err != nil {
				t.Fatal(err)
			}
			h := &connectorHandler{store: f.store, managed: map[string]*managedconnectors.Broker{name: broker}, config: &pluginConfigHandler{store: f.config, database: f.config.DB, identity: func(_ context.Context, r *http.Request) (string, *bladeauth.Claims, error) {
				user := r.Header.Get("X-Test-User")
				if user == "" {
					return "", nil, errors.New("未登录")
				}
				return user, &bladeauth.Claims{Sub: user}, nil
			}}, resolvePAT: func(context.Context, string, string) (string, error) {
				credentials++
				return "sk-blade-v3-private", nil
			}}
			mux := http.NewServeMux()
			mux.Handle("/api/connectors/{name}/push-settings", h)
			request := func(method, user, connector, body string) *httptest.ResponseRecorder {
				r := httptest.NewRequest(method, "/api/connectors/"+connector+"/push-settings", strings.NewReader(body))
				r.Header.Set("X-Test-User", user)
				w := httptest.NewRecorder()
				mux.ServeHTTP(w, r)
				return w
			}
			if w := request("GET", "", name, ""); w.Code != 401 {
				t.Fatal(w.Code, w.Body.String())
			}

			assertUnavailable := func(w *httptest.ResponseRecorder) {
				t.Helper()
				var view map[string]any
				if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &view) != nil || view["available"] != false || view["reason"] == "" || len(view) != 2 {
					t.Fatal("expected normal unavailable capability", w.Code, w.Body.String())
				}
			}
			for _, method := range []string{"GET", "PUT"} {
				assertUnavailable(request(method, "bob", name, `{"group_digest":"1h"}`))
				assertUnavailable(request(method, "alice", "connector.builtin.github", `{"group_digest":"1h"}`))
			}
			if calls != 0 || credentials != 0 {
				t.Fatal("unavailable capability reached upstream or credentials")
			}

			stale := httptest.NewRequest("PUT", "/api/connectors/"+name+"/push-settings?expected_connection_id=old", strings.NewReader(`{"group_digest":"1h"}`))
			stale.Header.Set("X-Test-User", "alice")
			staleResponse := httptest.NewRecorder()
			mux.ServeHTTP(staleResponse, stale)
			if staleResponse.Code != 409 || calls != 0 {
				t.Fatal("stale entry changed current connection", staleResponse.Code, calls)
			}

			for _, method := range []string{"GET", "PUT"} {
				w := request(method, "alice", name, `{"group_digest":"1h"}`)
				if w.Code != 200 || !strings.Contains(w.Body.String(), `"connection_id":"sw-alice"`) || !strings.Contains(w.Body.String(), `"available":true`) {
					t.Fatal(method, w.Code, w.Body.String())
				}
				if w.Header().Get("Cache-Control") != "no-store" || strings.Contains(w.Body.String(), "secret") || strings.Contains(w.Body.String(), "private") {
					t.Fatal("sensitive response", w.Body.String())
				}
			}
			if provider == "feishu" {
				for _, body := range []string{`{"ack_reaction":true}`, `{"group_digest":"1h","ack_reaction":false}`} {
					w := request("PUT", "alice", name, body)
					var view map[string]any
					if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &view) != nil || view["ack_reaction"] != ack || view["ack_reaction_available"] != false {
						t.Fatal("boolean ack setting was not preserved", w.Code, w.Body.String())
					}
				}
				for _, body := range []string{`{"ack_reaction":null}`, `{"ack_reaction":"true"}`, `{"ack_reaction_available":true}`} {
					w := request("PUT", "alice", name, body)
					if w.Code != 400 || ack {
						t.Fatal("invalid ack write applied", w.Code, w.Body.String())
					}
				}
			} else {
				w := request("PUT", "alice", name, `{"ack_reaction":true}`)
				if w.Code != 400 {
					t.Fatal("mail accepted ack", w.Code)
				}
				w = request("GET", "alice", name, "")
				if strings.Contains(w.Body.String(), "ack_reaction") {
					t.Fatal("mail exposed feishu switch", w.Body.String())
				}
			}

			for _, body := range []string{`{"group_digest":7}`, `{"unknown":"off"}`, `null`, `{} {}`, `{"group_digest":"off"}`} {
				w := request("PUT", "alice", name, body)
				if w.Code != 400 {
					t.Fatal(body, w.Code, w.Body.String())
				}
				if value != "1h" {
					t.Fatal("invalid update changed state")
				}
			}

			faultStatus = 503
			if w := request("GET", "alice", name, ""); w.Code != 503 || strings.Contains(w.Body.String(), "secret") {
				t.Fatal("real upstream failure must stay a failure", w.Code, w.Body.String())
			}
			sw.Close()
			if w := request("GET", "alice", name, ""); w.Code != 502 {
				t.Fatal("transport failure must be 5xx", w.Code, w.Body.String())
			}
			broker.SuperWork = managedconnectors.NewSuperWorkClient("")
			beforeCredentials := credentials

			for _, connector := range []string{name, "connector.builtin.github"} {
				for _, method := range []string{"GET", "PUT"} {
					assertUnavailable(request(method, "alice", connector, `{"group_digest":"1h"}`))
				}
			}

			if credentials != beforeCredentials {
				t.Fatal("offline frequency queried credential service")
			}

		})
	}
}
