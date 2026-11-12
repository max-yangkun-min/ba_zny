package server

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/blade-hq/blade-agent/ba/internal/apprpc"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	contextprojection "github.com/blade-hq/blade-agent/ba/internal/runner/context"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/gorilla/websocket"
	"github.com/redis/go-redis/v9"
)

func TestApplicationContextUsesCurrentSessionAuthorityAndConsumedCursor(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	mini := miniredis.RunT(t)
	gateway := apprpc.New(ctx, &redis.Options{Addr: mini.Addr()}, func(context.Context, *http.Request) (string, error) { return "alice", nil })
	defer gateway.Close()
	providerServer := httptest.NewServer(gateway)
	defer providerServer.Close()
	conn, _, err := (&websocket.Dialer{Subprotocols: []string{"blade-rpc", "blade-bearer." + base64.RawURLEncoding.EncodeToString([]byte("fixture-token"))}}).Dial("ws"+strings.TrimPrefix(providerServer.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	secret := "context-test-capability-123"
	params, _ := json.Marshal(map[string]any{"providerId": "pa-main", "capability": secret, "tools": []any{}})
	if err = conn.WriteJSON(apprpc.Message{JSONRPC: "2.0", ID: "register", Method: "provider/register", Params: params}); err != nil {
		t.Fatal(err)
	}
	var registered apprpc.Message
	if err = conn.ReadJSON(&registered); err != nil || registered.Error != nil {
		t.Fatalf("register: %v %+v", err, registered)
	}
	database, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	database.SetMaxOpenConns(1)
	for _, query := range []string{`CREATE TABLE users(id TEXT,org_id TEXT)`, `INSERT INTO users VALUES('alice','org')`, `CREATE TABLE sessions(id TEXT,user_id TEXT,plugin_selection TEXT,disable_tools_json TEXT)`, `INSERT INTO sessions VALUES('s1','alice','[]','[]')`} {
		if _, err = database.Exec(query); err != nil {
			t.Fatal(err)
		}
	}
	root := t.TempDir()
	meta := filepath.Join(root, ".resource-meta", "s1")
	if err = os.MkdirAll(meta, 0700); err != nil {
		t.Fatal(err)
	}
	sourcePath := filepath.Join(meta, "mcp-sources.json")
	if err = os.WriteFile(sourcePath, []byte(`[{"id":"pa","url":"blade-rpc://pa-main"},{"id":"second","url":"blade-rpc://pa-main"}]`), 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(meta, "mcp-credentials.json"), []byte(`{"pa":"`+secret+`","second":"`+secret+`"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.MkdirAll(filepath.Join(root, "s1", ".blade", "history"), 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.MkdirAll(filepath.Join(root, "s1", "workspace"), 0700); err != nil {
		t.Fatal(err)
	}
	writer, err := sessions.OpenWriter(root, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	if _, err = writer.Append(ctx, sessions.Entry{Kind: "session_header", ID: "s1"}); err != nil {
		t.Fatal(err)
	}
	requests := make(chan map[string]any, 8)
	var value atomic.Value
	value.Store("first")
	go func() {
		for {
			var request apprpc.Message
			if conn.ReadJSON(&request) != nil {
				return
			}
			var params map[string]any
			_ = json.Unmarshal(request.Params, &params)
			requests <- params
			result, _ := json.Marshal(map[string]any{"attachments": []map[string]any{{"id": "events", "label": "界面操作", "content": value.Load(), "data": map[string]any{"through": 5}}}})
			_ = conn.WriteJSON(apprpc.Message{JSONRPC: "2.0", ID: request.ID, Result: result})
		}
	}()
	mux := http.NewServeMux()
	registerRunnerApplicationContext(mux, &sessionmcp.Store{DB: database, Workspace: root}, gateway)
	var httpCalls atomic.Int32
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { httpCalls.Add(1); mux.ServeHTTP(w, r) }))
	defer backend.Close()
	client, err := serverapi.NewGateway(backend.URL, make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	lookup := serverapi.Lookup{SessionID: "s1", UserID: "alice", Input: json.RawMessage(`{"message":"original"}`)}
	if atoms, err := client.ApplicationAtoms(ctx, lookup, "run-one"); err != nil || len(atoms) != 0 || httpCalls.Load() != 0 {
		t.Fatalf("ordinary input added RPC: %+v %v", atoms, err)
	}
	lookup.Input = json.RawMessage(`{"message":"original","client_request_id":"request-one","received_at":"2026-11-12T00:00:00Z","time_zone":"Asia/Shanghai","context_sources":[{"source":"session:pa","arguments":{"selection":"frozen"}}]}`)
	first, err := client.ApplicationAtoms(ctx, lookup, "run-one")
	if err != nil || len(first) != 1 || first[0].Status != "present" {
		t.Fatalf("first source: %+v %v", first, err)
	}
	received := <-requests
	if received["requestId"] != "request-one" || received["timeZone"] != "Asia/Shanghai" || received["arguments"].(map[string]any)["selection"] != "frozen" {
		t.Fatalf("input identity changed: %+v", received)
	}
	history, err := writer.Entries()
	if err != nil {
		t.Fatal(err)
	}
	records, err := contextprojection.Project(first, sessions.HistoryFromEntries(history))
	if err != nil || len(records) != 1 {
		t.Fatalf("project: %+v %v", records, err)
	}
	if _, err = writer.Append(ctx, records[0]); err != nil {
		t.Fatal(err)
	}
	// A durable Context write alone never acknowledges an input or its cursor.
	if _, err = client.ApplicationAtoms(ctx, lookup, "run-one"); err != nil {
		t.Fatal(err)
	}
	if prior := (<-requests)["previous"].(map[string]any); len(prior) != 0 {
		t.Fatalf("unconsumed Context advanced cursor: %+v", prior)
	}
	if _, err = writer.Append(ctx, sessions.Entry{Kind: "message", ID: "actual-user", ParentID: records[0].ID, Message: json.RawMessage(`{"role":"user","content":"original"}`), Extra: map[string]json.RawMessage{"client_request_id": json.RawMessage(`"request-one"`), "input_run_id": json.RawMessage(`"run-one"`)}}); err != nil {
		t.Fatal(err)
	}
	value.Store("latest")
	latest, err := client.ApplicationAtoms(ctx, lookup, "run-one")
	if err != nil || !strings.Contains(latest[0].Value.Content.(string), "latest") {
		t.Fatalf("source did not refresh: %+v %v", latest, err)
	}
	prior := (<-requests)["previous"].(map[string]any)
	if prior["events"].(map[string]any)["through"] != float64(5) {
		t.Fatalf("consumed cursor not restored: %+v", prior)
	}
	// Even a provider shared by two admitted sources has separate contribution
	// identities and receives only its own consumed cursor.
	secondLookup := lookup
	secondLookup.Input = json.RawMessage(`{"client_request_id":"request-two","context_sources":[{"source":"session:second"}]}`)
	second, err := client.ApplicationAtoms(ctx, secondLookup, "run-two")
	if err != nil || len(second) != 1 || second[0].Name == first[0].Name || second[0].Value.Source["key"] == first[0].Value.Source["key"] {
		t.Fatalf("source contribution identities collided: %+v %v", second, err)
	}
	if prior := (<-requests)["previous"].(map[string]any); len(prior) != 0 {
		t.Fatalf("another source received a consumed cursor: %+v", prior)
	}
	for _, bad := range []serverapi.Lookup{{SessionID: "s1", UserID: "bob", Input: lookup.Input}, {SessionID: "another", UserID: "alice", Input: lookup.Input}, {SessionID: "s1", UserID: "alice", Input: json.RawMessage(`{"context_sources":[{"source":"session:other"}]}`)}} {
		atoms, err := client.ApplicationAtoms(ctx, bad, "bad-run")
		if err != nil || len(atoms) != 1 || atoms[0].Status != "unavailable" || atoms[0].Value != nil {
			t.Fatalf("source crossed authority: %+v %v", atoms, err)
		}
	}
	if err = os.WriteFile(sourcePath, []byte(`[]`), 0600); err != nil {
		t.Fatal(err)
	}
	atoms, err := client.ApplicationAtoms(ctx, lookup, "run-one")
	if err != nil || len(atoms) != 1 || atoms[0].Status != "unavailable" {
		t.Fatalf("revoked source reused registration: %+v %v", atoms, err)
	}
	if len(requests) != 0 {
		t.Fatal("unauthorized source reached provider")
	}
}
