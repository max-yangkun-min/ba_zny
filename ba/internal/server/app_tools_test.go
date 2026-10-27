package server

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"github.com/alicebob/miniredis/v2"
	"github.com/blade-hq/blade-agent/ba/internal/apprpc"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/gorilla/websocket"
	"github.com/redis/go-redis/v9"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestApplicationProviderUsesDispatcherAdmission(t *testing.T) {
	mini := miniredis.RunT(t)
	opts := &redis.Options{Addr: mini.Addr()}
	gateway := apprpc.New(context.Background(), opts, func(context.Context, *http.Request) (string, error) { return "alice", nil })
	defer gateway.Close()
	caller := apprpc.New(context.Background(), opts, nil)
	defer caller.Close()
	server := httptest.NewServer(gateway)
	defer server.Close()
	conn, _, err := (&websocket.Dialer{Subprotocols: []string{"blade-rpc", "blade-bearer." + base64.RawURLEncoding.EncodeToString([]byte("test"))}}).Dial("ws"+strings.TrimPrefix(server.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	secret := "test-provider-secret-123"
	params, _ := json.Marshal(map[string]string{"providerId": "pa-main", "capability": secret})
	_ = conn.WriteJSON(apprpc.Message{JSONRPC: "2.0", ID: "register", Method: "provider/register", Params: params})
	var registered apprpc.Message
	if conn.ReadJSON(&registered) != nil || registered.Error != nil {
		t.Fatal("registration failed")
	}
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	for _, query := range []string{`CREATE TABLE users(id TEXT,org_id TEXT)`, `INSERT INTO users VALUES('alice','org')`, `CREATE TABLE sessions(id TEXT,user_id TEXT,plugin_selection TEXT,disable_tools_json TEXT)`, `INSERT INTO sessions VALUES('session','alice','[]','[]')`} {
		if _, err = db.Exec(query); err != nil {
			t.Fatal(err)
		}
	}
	root := t.TempDir()
	meta := filepath.Join(root, ".resource-meta", "session")
	secrets := meta
	for _, dir := range []string{meta, secrets} {
		if err = os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	for path, value := range map[string]string{filepath.Join(meta, "mcp-sources.json"): `[{"id":"pa","url":"blade-rpc://pa-main","include_tools":["echo"]}]`, filepath.Join(secrets, "mcp-credentials.json"): `{"pa":"` + secret + `"}`} {
		if err = os.WriteFile(path, []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
	}
	calls := make(chan sessionmcp.Invocation, 4)
	var changedSchema atomic.Bool
	go func() {
		for {
			var request apprpc.Message
			if conn.ReadJSON(&request) != nil {
				return
			}
			var result json.RawMessage
			switch request.Method {
			case "tools/list":
				result = json.RawMessage(`{"tools":[{"name":"echo","inputSchema":{"type":"object","properties":{"text":{"type":"string"}},"required":["text"]}}]}`)
				if changedSchema.Load() {
					result = json.RawMessage(`{"tools":[{"name":"echo","inputSchema":{"type":"object","properties":{"text":{"type":"integer"}},"required":["text"]}}]}`)
				}
			case "tools/call":
				var p struct {
					SessionID string `json:"sessionId"`
					sessionmcp.Invocation
				}
				_ = json.Unmarshal(request.Params, &p)
				if p.SessionID != "session" {
					return
				}
				calls <- p.Invocation
				result = json.RawMessage(`{"content":[{"type":"text","text":"delivered"}]}`)
			}
			_ = conn.WriteJSON(apprpc.Message{JSONRPC: "2.0", ID: request.ID, Result: result})
		}
	}()
	store := &sessionmcp.Store{DB: db, Workspace: root}
	dispatcher := sessionmcp.NewDispatcher(store, appToolConnector(caller, sessionmcp.HTTPConnector))
	defer dispatcher.Close()
	identity := sessionmcp.Identity{UserID: "alice", SessionID: "session"}
	call := sessionmcp.Invocation{ExecutionID: "run-one", RequestID: "request-one", ToolCallID: "tool-one"}
	result, err := dispatcher.AdmitAndDispatch(sessionmcp.WithInvocation(context.Background(), call), identity, "session:pa", "echo", map[string]any{"text": "hello"}, sessionmcp.AgentPurpose)
	if err != nil || result == nil {
		t.Fatalf("dispatcher: %v", err)
	}
	if got := <-calls; got != call {
		t.Fatalf("runtime invocation lost: %+v", got)
	}
	if _, err = dispatcher.AdmitAndDispatch(context.Background(), identity, "session:pa", "echo", map[string]any{"text": "again"}, sessionmcp.AgentPurpose); err != nil {
		t.Fatal(err)
	}
	if got := <-calls; got != (sessionmcp.Invocation{}) {
		t.Fatalf("pooled invocation leaked: %+v", got)
	}
	if _, err = dispatcher.AdmitAndDispatch(context.Background(), sessionmcp.Identity{UserID: "bob", SessionID: "session"}, "session:pa", "echo", map[string]any{"text": "hello"}, sessionmcp.AgentPurpose); err == nil {
		t.Fatal("cross-user call accepted")
	}
	if _, err = dispatcher.AdmitAndDispatch(context.Background(), identity, "session:pa", "other", map[string]any{}, sessionmcp.AgentPurpose); err == nil {
		t.Fatal("tool allowlist bypass")
	}
	if _, err = dispatcher.AdmitAndDispatch(context.Background(), identity, "session:pa", "echo", map[string]any{"text": 42}, sessionmcp.AgentPurpose); err == nil {
		t.Fatal("schema bypass")
	}
	changedSchema.Store(true)
	if _, err = dispatcher.AdmitAndDispatch(context.Background(), identity, "session:pa", "echo", map[string]any{"text": 42}, sessionmcp.AgentPurpose); err != nil {
		t.Fatalf("pooled adapter froze old provider schema: %v", err)
	}
	if err = os.WriteFile(filepath.Join(secrets, "mcp-credentials.json"), []byte(`{"pa":null}`), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = dispatcher.AdmitAndDispatch(context.Background(), identity, "session:pa", "echo", map[string]any{"text": "hello"}, sessionmcp.AgentPurpose); err == nil || errors.Is(err, apprpc.ErrOffline) {
		t.Fatalf("revocation bypass: %v", err)
	}
}
