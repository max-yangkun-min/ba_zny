package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/feishu"
	"github.com/blade-hq/blade-agent/ba/internal/host/managedconnectors"
	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
)

func TestManagedRemovalHTTPUsesCurrentOwnerAndConfirmedConnection(t *testing.T) {
	f := managedFiles(t)
	var removals atomic.Int32
	sw := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/connections/sw-alice/disconnect":
			if r.Method != "POST" || r.Header.Get("Authorization") != "Bearer sk-blade-v3-private" {
				t.Error("removal did not use the owned server PAT", r.Method)
			}
			removals.Add(1)
			w.Write([]byte(`{"disconnected":true}`))
		case "/v1/feishu/catalog":
			w.Write([]byte(`{"capabilities":[],"selected_capabilities":[]}`))
		default:
			t.Error("remove called an unowned/new connection route", r.URL.Path)
		}
	}))
	defer sw.Close()
	f.broker.SuperWork = managedconnectors.NewSuperWorkClient(sw.URL)
	h := &connectorHandler{store: f.store, managed: map[string]*managedconnectors.Broker{feishu.Name: f.broker}, config: &pluginConfigHandler{store: f.config, database: f.config.DB, identity: func(_ context.Context, r *http.Request) (string, *bladeauth.Claims, error) {
		user := r.Header.Get("X-Test-User")
		if user == "" {
			return "", nil, errors.New("not logged in")
		}
		return user, &bladeauth.Claims{Sub: user}, nil
	}}, resolvePAT: func(_ context.Context, _ string, subject string) (string, error) {
		if subject == "alice" {
			return "sk-blade-v3-private", nil
		}
		return "sk-blade-v3-bob", nil
	}}
	mux := http.NewServeMux()
	mux.Handle("POST /api/connectors/{name}/authorization", h)
	ba := httptest.NewServer(mux)
	defer ba.Close()
	remove := func(user, expected string) (int, map[string]any) {
		t.Helper()
		body, _ := json.Marshal(map[string]any{"action": "remove", "expected_connection_id": expected})
		req, _ := http.NewRequest("POST", ba.URL+"/api/connectors/"+feishu.Name+"/authorization", bytes.NewReader(body))
		req.Header.Set("X-Test-User", user)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		var view map[string]any
		if err := json.NewDecoder(res.Body).Decode(&view); err != nil {
			t.Fatal(err)
		}
		raw, _ := json.Marshal(view)
		if strings.Contains(string(raw), "sk-blade") {
			t.Fatal("PAT exposed by public removal API")
		}
		return res.StatusCode, view
	}
	if status, _ := remove("", "sw-alice"); status == 200 {
		t.Fatal("anonymous removal accepted")
	}
	if status, v := remove("bob", "sw-alice"); status != 200 || v["phase"] != "disconnected" || v["connection_id"] != nil {
		t.Fatal("foreign account saw an owned binding", status, v)
	}
	if removals.Load() != 0 {
		t.Fatal("foreign request removed Alice's SW connection")
	}
	if status, _ := remove("alice", ""); status != 422 || removals.Load() != 0 {
		t.Fatal("missing confirmation scope removed a connection", status)
	}
	if status, response := remove("alice", "stale-id"); status != 409 || removals.Load() != 0 || strings.Contains(response["detail"].(string), "SW 授权仍保留") {
		t.Fatal("stale confirmation removed a connection", status)
	}
	status, view := remove("alice", "sw-alice")
	if status != 200 || view["phase"] != "disconnected" || view["enabled"] != false || view["connection_id"] != nil || view["app_id"] != nil || removals.Load() != 1 {
		t.Fatal("owned removal was not returned as a fresh view", status, view)
	}
	connection, err := f.config.ReadConnection(context.Background(), pluginconfig.Identity{OrgID: "org", UserID: "alice"}, feishu.Name)
	if err != nil || connection.Status != "disconnected" || connection.AccountLabel != "" || connection.VerifiedAt != "" || connection.State["pat"] != "sk-blade-v3-private" || connection.State["app_id"] != nil || connection.State["connection_id"] != "" {
		t.Fatal("public removal did not persist the cleared owned binding", connection, err)
	}
	if status, _ := remove("alice", "sw-alice"); status != 200 || removals.Load() != 1 {
		t.Fatal("confirmed retry deleted a second connection", status)
	}
}
