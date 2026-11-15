package server

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/feishu"
	"github.com/blade-hq/blade-agent/ba/internal/host/managedconnectors"
	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
)

func TestFeishuBotRoutesKeepOwnerInstanceAndUnknownReceipt(t *testing.T) {
	f := managedFiles(t)
	var calls int
	var lastPath string
	var lastInput map[string]any
	corrupt := false
	sw := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		lastPath = r.URL.Path
		if r.Header.Get("Authorization") != "Bearer sk-blade-v3-alice" {
			writeJSON(w, 404, map[string]any{"code": "NOT_FOUND"})
			return
		}
		if r.Method != http.MethodGet {
			lastInput = nil
			_ = json.NewDecoder(r.Body).Decode(&lastInput)
		}
		switch r.URL.Path {
		case "/api/feishu/connections":
			if r.Method == http.MethodGet {
				writeJSON(w, 200, map[string]any{"items": []any{map[string]any{"connection_id": "office"}, map[string]any{"connection_id": "bot-a", "purpose": "bot"}}})
			} else {
				writeJSON(w, 200, map[string]any{"connection_id": "bot-a", "purpose": "bot"})
			}
		case "/api/feishu/connections/bot-a", "/api/feishu/connections/bot-a/actions", "/v1/subscriptions", "/v1/subscriptions/bot-a":
			writeJSON(w, 200, map[string]any{"connection_id": "bot-a", "purpose": "bot"})
		case "/v1/connections/bot-a/disconnect":
			writeJSON(w, 200, map[string]any{"disconnected": true})
		case "/api/feishu/connections/bot-a/operations/message_send", "/api/feishu/connections/bot-a/operations/operations_get":
			if lastInput["request_id"] == "missing" {
				writeJSON(w, 200, map[string]any{"ok": false, "outcome": "failed", "error": map[string]any{"code": "NOT_FOUND", "retryable": false}, "reference_scope": lastInput["reference_scope"], "trace_id": "receipt-missing"})
				return
			}
			writeJSON(w, 200, map[string]any{"ok": true, "outcome": "unknown", "data": map[string]any{"operation_id": "op-fixed", "status": "unknown"}})
		case "/api/feishu/connections/bot-a/operations/message_resource_download":
			writeJSON(w, 200, map[string]any{"ok": true, "data": map[string]any{"artifact_id": serverArtifactID, "path": "/private/sw/file", "download_path": "http://untrusted/file"}})
		case "/v1/connections/bot-a/files/" + serverArtifactID:
			digest := sha256.Sum256([]byte("file"))
			w.Header().Set("Content-Length", "4")
			w.Header().Set("X-Artifact-SHA256", hex.EncodeToString(digest[:]))
			if corrupt {
				_, _ = w.Write([]byte("oops"))
			} else {
				_, _ = w.Write([]byte("file"))
			}
		default:
			t.Errorf("used unexpected or default connection route: %s", r.URL.Path)
			w.WriteHeader(500)
		}
	}))
	defer sw.Close()
	f.broker.SuperWork = managedconnectors.NewSuperWorkClient(sw.URL)
	h := &connectorHandler{store: f.store, managed: map[string]*managedconnectors.Broker{feishu.Name: f.broker}, config: &pluginConfigHandler{store: f.config, database: f.config.DB, identity: func(_ context.Context, r *http.Request) (string, *bladeauth.Claims, error) {
		user := r.Header.Get("X-Test-User")
		if user == "" {
			return "", nil, errors.New("not authenticated")
		}
		return user, &bladeauth.Claims{Sub: user}, nil
	}}, resolvePAT: func(_ context.Context, _ string, subject string) (string, error) {
		return "sk-blade-v3-" + subject, nil
	}}
	table := cloneRoutes(routes)
	for index := range table {
		if strings.HasPrefix(table[index].path, feishuBotsPath) {
			table[index].handler = h
		}
	}
	router := routerWithRoutes(table, nil)
	call := func(user, method, path, body string, expected int) string {
		t.Helper()
		request := httptest.NewRequest(method, path, strings.NewReader(body))
		request.Header.Set("X-Test-User", user)
		response := httptest.NewRecorder()
		router.ServeHTTP(response, request)
		if response.Code != expected {
			t.Fatalf("%s %s: %d %s", method, path, response.Code, response.Body.String())
		}
		return response.Body.String()
	}
	listing := call("alice", "GET", feishuBotsPath, "", 200)
	if strings.Contains(listing, "office") || !strings.Contains(listing, "bot-a") {
		t.Fatal("office connection mixed into bot list", listing)
	}
	call("alice", "POST", feishuBotsPath, `{"request_id":"persistent-create"}`, 200)
	if lastInput["request_id"] != "persistent-create" || lastInput["purpose"] != "bot" {
		t.Fatal("lost create identity", lastInput)
	}
	call("alice", "GET", feishuBotsPath+"/bot-a", "", 200)
	call("alice", "POST", feishuBotsPath+"/bot-a/actions", `{"action":"poll","attempt_id":"attempt-fixed"}`, 200)
	if lastInput["attempt_id"] != "attempt-fixed" {
		t.Fatal("lost attempt identity")
	}
	call("alice", "POST", feishuBotsPath+"/bot-a/subscription", `{"push_url":"https://pa.example/push"}`, 200)
	if lastPath != "/v1/subscriptions" || lastInput["connection_id"] != "bot-a" {
		t.Fatal("lost subscription instance")
	}
	call("alice", "PATCH", feishuBotsPath+"/bot-a/subscription", `{"enabled":false}`, 200)
	call("alice", "POST", feishuBotsPath+"/bot-a/disconnect", `{}`, 200)
	scope := `"reference_scope":{"connection_id":"bot-a","app_id":"app-a"}`
	unknown := call("alice", "POST", feishuBotsPath+"/bot-a/operations/message_send", `{"chat_id":"oc-a","text":"**reply**","idempotency_key":"fixed","question":{"id":"q","options":[{"id":"0","label":"继续"}]},"card_callback_enabled":false,`+scope+`}`, 200)
	if !strings.Contains(unknown, `"unknown"`) || lastInput["idempotency_key"] != "fixed" {
		t.Fatal("unknown send result or key changed")
	}
	call("alice", "POST", feishuBotsPath+"/bot-a/operations/operations_get", `{"operation_id":"op-fixed",`+scope+`}`, 200)
	if lastInput["operation_id"] != "op-fixed" {
		t.Fatal("receipt identity changed")
	}
	call("alice", "POST", feishuBotsPath+"/bot-a/operations/operations_get", `{"idempotency_key":"fixed",`+scope+`}`, 200)
	if lastInput["idempotency_key"] != "fixed" || lastInput["operation_id"] != nil {
		t.Fatal("lost original text identity during response-loss recovery", lastInput)
	}
	call("alice", "POST", feishuBotsPath+"/bot-a/operations/operations_get", `{"request_id":"upload-fixed",`+scope+`}`, 200)
	if lastInput["request_id"] != "upload-fixed" || lastInput["operation_id"] != nil {
		t.Fatal("lost original upload identity during response-loss recovery", lastInput)
	}
	missing := call("alice", "POST", feishuBotsPath+"/bot-a/operations/operations_get", `{"request_id":"missing",`+scope+`}`, 200)
	if !strings.Contains(missing, `"code":"NOT_FOUND"`) || !strings.Contains(missing, `"ok":false`) || !strings.Contains(missing, `"connection_id":"bot-a"`) || !strings.Contains(missing, `"trace_id":"receipt-missing"`) {
		t.Fatal("missing receipt lost its scoped failure", missing)
	}
	before := calls
	call("alice", "POST", feishuBotsPath+"/bot-a/operations/arbitrary_url", `{}`, 404)
	call("alice", "POST", feishuBotsPath+"/bot-a/operations/message_send", `{"connection_id":"office",`+scope+`}`, 422)
	call("alice", "POST", feishuBotsPath+"/bot-a/operations/message_send", `{"reference_scope":{"connection_id":"other","app_id":"app-a"}}`, 422)
	call("alice", "POST", feishuBotsPath+"/bot-a/actions", `{"action":"user"}`, 422)
	if calls != before {
		t.Fatal("invalid arguments reached SW")
	}
	call("bob", "GET", feishuBotsPath+"/bot-a", "", 404)
	request := httptest.NewRequest("GET", feishuBotsPath, nil)
	response := httptest.NewRecorder()
	router.ServeHTTP(response, request)
	if response.Code == 200 {
		t.Fatal("anonymous access allowed")
	}
	resource := call("alice", "POST", feishuBotsPath+"/bot-a/operations/message_resource_download", `{"message_id":"om-a","file_key":"file-a","type":"file",`+scope+`}`, 200)
	if strings.Contains(resource, "/private/sw") || strings.Contains(resource, "http://untrusted") || !strings.Contains(resource, feishuBotsPath+"/bot-a/files/") {
		t.Fatal("unsafe resource location", resource)
	}
	if got := call("alice", "GET", feishuBotsPath+"/bot-a/files/"+serverArtifactID, "", 200); got != "file" {
		t.Fatal("artifact bytes changed")
	}
	corrupt = true
	call("alice", "GET", feishuBotsPath+"/bot-a/files/"+serverArtifactID, "", 502)
}
