package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log"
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

func TestManagedMailCredentialsHTTP(t *testing.T) {
	f := managedFiles(t)
	root := filepath.Join(t.TempDir(), "connectors")
	if err := os.CopyFS(root, os.DirFS("../../../builtin/connectors")); err != nil {
		t.Fatal(err)
	}
	f.store.Local.BuiltinRoot = root
	var logs bytes.Buffer
	previous := log.Writer()
	log.SetOutput(&logs)
	defer log.SetOutput(previous)
	for _, provider := range []string{"qq-mail", "netease-mail"} {
		t.Run(provider, func(t *testing.T) {
			name := "connector.builtin." + provider
			email := "alice@qq.com"
			if provider == "netease-mail" {
				email = "alice@163.com"
			}
			for _, outcome := range []string{"拒绝授权", "上游错误", "未就绪", "成功", "重连失败"} {
				t.Run(outcome, func(t *testing.T) {
					calls := []string{}
					candidate := "mail-" + provider
					if outcome == "重连失败" {
						candidate += "-new"
					}
					sw := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
						calls = append(calls, r.Method+" "+r.URL.Path)
						if r.Header.Get("Authorization") != "Bearer sk-blade-v3-private" {
							t.Error("未使用本人 PAT")
						}
						var input map[string]any
						if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
							t.Error(err)
						}
						if r.URL.Path == "/v1/connections" {
							if r.Method != "POST" || len(input) != 1 || input["provider"] != provider {
								t.Error("建连接参数错误", input)
							}
							json.NewEncoder(w).Encode(map[string]any{"connection_id": candidate})
							return
						}
						if r.Method != "PUT" || r.URL.Path != "/v1/connections/"+candidate+"/credentials" || len(input) != 2 || input["email"] != email || input["authorization_code"] != "private-mail-code" {
							t.Error("凭据透传错误")
						}
						if outcome == "拒绝授权" || outcome == "重连失败" {
							w.WriteHeader(400)
							w.Write([]byte(`{"code":"AUTH_REQUIRED","detail":"原始错误 private-mail-code"}`))
							return
						}
						if outcome == "上游错误" {
							w.WriteHeader(503)
							w.Write([]byte(`{"detail":"private-mail-code"}`))
							return
						}
						json.NewEncoder(w).Encode(map[string]any{"provider": provider, "connection_id": "mail-" + provider, "connected": outcome == "成功", "phase": "connected", "label": email})
					}))
					defer sw.Close()
					broker := &managedconnectors.Broker{ConnectorName: name, Store: f.config, SuperWork: managedconnectors.NewSuperWorkClient(sw.URL)}
					h := &connectorHandler{store: f.store, managed: map[string]*managedconnectors.Broker{name: broker}, config: &pluginConfigHandler{store: f.config, database: f.config.DB, identity: func(_ context.Context, r *http.Request) (string, *bladeauth.Claims, error) {
						user := r.Header.Get("X-Test-User")
						if user == "" {
							return "", nil, errors.New("未登录")
						}
						return user, &bladeauth.Claims{Sub: user}, nil
					}}, resolvePAT: func(context.Context, string, string) (string, error) { return "sk-blade-v3-private", nil }}
					mux := http.NewServeMux()
					mux.Handle("POST /api/connectors/{name}/authorization", h)
					request := func(user, expected string) *httptest.ResponseRecorder {
						body, _ := json.Marshal(map[string]any{"action": "credentials", "email": email, "authorization_code": "private-mail-code", "expected_connection_id": expected})
						r := httptest.NewRequest("POST", "/api/connectors/"+name+"/authorization", bytes.NewReader(body))
						r.Header.Set("X-Test-User", user)
						w := httptest.NewRecorder()
						mux.ServeHTTP(w, r)
						return w
					}
					if w := request("", "other"); w.Code != 401 {
						t.Fatal("未登录提交", w.Code)
					}
					if w := request("alice", "other"); w.Code != 409 {
						t.Fatal("跨连接提交", w.Code)
					}
					w := request("alice", "")
					if outcome == "成功" {
						if w.Code != 200 || !strings.Contains(w.Body.String(), `"enabled":true`) {
							t.Fatal(w.Code, w.Body.String())
						}
					} else if w.Code < 400 {
						t.Fatal("失败未拒绝", w.Code, w.Body.String())
					}
					if len(calls) != 2 || calls[0] != "POST /v1/connections" || !strings.HasPrefix(calls[1], "PUT ") {
						t.Fatal("未直接建连接并提交", calls)
					}
					if (outcome == "拒绝授权" || outcome == "重连失败") && !strings.Contains(w.Body.String(), "邮件服务拒绝授权") {
						t.Fatal("丢失业务文案", w.Body.String())
					}
					connection, state, err := broker.Read(context.Background(), pluginconfig.Identity{OrgID: "org", UserID: "alice"})
					if err != nil {
						t.Fatal(err)
					}
					if (outcome == "成功" || outcome == "重连失败") != state.Enabled {
						t.Fatal("失败启用或破坏有效绑定", connection, state)
					}
					_, bob, err := broker.Read(context.Background(), pluginconfig.Identity{OrgID: "org", UserID: "bob"})
					if err != nil || bob.ConnectionID != "" {
						t.Fatal("跨用户绑定泄漏", bob, err)
					}
					if outcome == "重连失败" && state.ConnectionID != "mail-"+provider {
						t.Fatal("失败替换了原绑定", state.ConnectionID)
					}
					raw, _ := json.Marshal(state)
					if strings.Contains(string(raw), "private-mail-code") || strings.Contains(w.Body.String(), "private-mail-code") || strings.Contains(logs.String(), "private-mail-code") {
						t.Fatal("授权码进入状态、响应或日志")
					}
				})
			}
		})
	}
}
