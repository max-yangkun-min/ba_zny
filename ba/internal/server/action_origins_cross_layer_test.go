package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/actiongate"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type pushGateAuthority struct{ admission sessionmcp.Admission }

func (a *pushGateAuthority) List(context.Context, sessionmcp.Identity) ([]sessionmcp.Entry, error) {
	return nil, nil
}
func (a *pushGateAuthority) Admit(context.Context, sessionmcp.Identity, string, sessionmcp.Purpose) (sessionmcp.Admission, error) {
	return a.admission, nil
}
func (a *pushGateAuthority) Expire(context.Context, sessionmcp.Identity, sessionmcp.Admission) error {
	return nil
}
func (a *pushGateAuthority) RecordConnectionResult(context.Context, sessionmcp.Identity, sessionmcp.Admission, sessionmcp.Purpose, *mcp.CallToolResult) error {
	return nil
}

// Uses real PA HTTP ingress/routing/SQLite, SDK HTTP, BA authentication/origin
// handlers and SQLite, queue attestation and MCP dispatch. The SW catalog and
// provider are fixtures; this does not claim a live SW/runner/model E2E result.
func TestManagedPushDelegationOriginalPlaceCrossLayer(t *testing.T) {
	if os.Getenv("PA_ACTION_GATE_TEST") != "1" {
		t.Skip("opt-in PA/SDK/BA integration requires pnpm and installed workspace dependencies")
	}
	for _, merged := range []bool{false, true} {
		t.Run(map[bool]string{false: "trusted-current", true: "merged-unknown"}[merged], func(t *testing.T) { managedPushDelegationCrossLayer(t, merged) })
	}
}
func managedPushDelegationCrossLayer(t *testing.T, merged bool) {
	chain, users := newTestChain(t, &fakeVerifier{claims: claimsFor("alice")}, nil)
	chain.purposeKey = []byte(strings.Repeat("k", 32))
	backend, err := serviceauth.SealCredential(chain.purposeKey, "backend", "test-pat", time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	owner, err := chain.ResolveUserID(context.Background(), bearer(backend), false)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = users.DB.Exec(actiongate.Schema + `CREATE TABLE sessions(id TEXT PRIMARY KEY,user_id TEXT);CREATE TABLE prepared_chat_requests(session_id TEXT,client_request_id TEXT,item_id TEXT,payload TEXT);CREATE TABLE queued_chat_messages(id TEXT,session_id TEXT,client_request_id TEXT,execution_id TEXT,target_run_id TEXT);`); err != nil {
		t.Fatal(err)
	}
	for _, session := range []string{"main-session", "worker-session"} {
		if _, err = users.DB.Exec("INSERT INTO sessions VALUES(?,?)", session, owner); err != nil {
			t.Fatal(err)
		}
	}
	store := &actiongate.Store{DB: users.DB, CipherKey: chain.purposeKey}
	origins := &actionOriginHandler{store: store, identity: chain.consoleIdentity, key: chain.purposeKey}
	mux := http.NewServeMux()
	mux.Handle(actionBindingsPath, origins)
	mux.HandleFunc("/api/connectors/connector.builtin.feishu/authorization", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]any{"phase": "ready", "connection_id": "conn", "app_id": "app", "enabled": true, "connected": true, "delivery_bound": true, "subscription_state": "enabled", "push_identity": map[string]string{"platform": "feishu", "connection_id": "conn", "app_id": "app"}})
	})
	api := httptest.NewServer(mux)
	defer api.Close()
	spec := filepath.Join(t.TempDir(), "input.json")
	raw, _ := json.Marshal(map[string]any{"url": api.URL, "token": backend, "owner": owner, "merged_unknown": merged})
	if err = os.WriteFile(spec, raw, 0600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "pnpm", "--dir", "apps/personal-agent", "exec", "tsx", "tests/fixtures/approval-push.ts", spec)
	command.Dir = filepath.Clean("../../..")
	output, err := command.CombinedOutput()
	if err != nil {
		t.Fatalf("PA fixture: %v\n%s", err, output)
	}
	t.Logf("PA persisted identities: %s", output)
	if _, err = users.DB.Exec(`INSERT INTO prepared_chat_requests VALUES('worker-session','worker-request','worker-item','{}');INSERT INTO queued_chat_messages VALUES('worker-item','worker-session','worker-request','worker-execution',NULL)`); err != nil {
		t.Fatal(err)
	}
	if err = store.ConfirmPrepared(ctx, users.DB, owner, "worker-session", "worker-request", "worker-item"); err != nil {
		t.Fatal(err)
	}

	source, err := store.ResolveInvocation(ctx, owner, "worker-session", "worker-request", "worker-execution")
	if err != nil || !source.Bound || source.Private || source.Unresolved != merged || len(source.Places) != 1 || source.Places[0].Conversation != "current-chat" {
		t.Fatalf("current origin lost: %+v %v", source, err)
	}
	if len(source.Materials) != 1 || !strings.Contains(source.Materials[0], "current-chat-message") || strings.Contains(source.Materials[0], "digest") || strings.Contains(source.Materials[0], "old-chat") {
		t.Fatalf("source materials must contain trigger messages only: %+v", source.Materials)
	}
	if source.Places[0].ConversationName != "验收测试群" {
		t.Fatalf("name lost: %+v", source.Places)
	}
	var calls atomic.Int32
	provider := mcp.NewServer(&mcp.Implementation{Name: "test-provider", Version: "1"}, nil)
	provider.AddTool(&mcp.Tool{Name: "message_send", InputSchema: map[string]any{"type": "object"}}, func(context.Context, *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		calls.Add(1)
		return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: "provider receipt"}}}, nil
	})
	remote := httptest.NewServer(mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return provider }, &mcp.StreamableHTTPOptions{JSONResponse: true}))
	defer remote.Close()
	authority := &pushGateAuthority{admission: sessionmcp.Admission{ID: "feishu", Plugin: "connector.builtin.feishu", Server: "feishu", Transport: "streamable-http", URL: remote.URL, Connector: &sessionmcp.ConnectorDefinition{}, DeploymentEndpoint: true, PublicBinding: &sessionmcp.PublicBinding{ConnectionID: "conn", AppID: "app", AccountLabel: "test bot"}, FixedArguments: map[string]any{"connection_id": "conn"}, RuleValues: map[string]string{"message_send": "allow"}}}
	dispatcher := sessionmcp.NewDispatcher(authority, sessionmcp.HTTPConnector)
	defer dispatcher.Close()
	dispatcher.Actions = store
	for i, tc := range []struct {
		chat             string
		private, pending bool
	}{{"current-chat", false, merged}, {"other-chat", false, true}, {"current-chat", true, true}} {
		if tc.private {
			if err = store.MarkPrivate(ctx, owner, "worker-session", "worker-request"); err != nil {
				t.Fatal(err)
			}
		}
		invocation := sessionmcp.WithInvocation(ctx, sessionmcp.Invocation{RequestID: "worker-request", ExecutionID: "worker-execution", ToolCallID: []string{"original", "cross", "private"}[i]})
		before := calls.Load()
		result, e := dispatcher.AdmitAndDispatch(invocation, sessionmcp.Identity{UserID: owner, SessionID: "worker-session"}, "feishu", "message_send", map[string]any{"chat_id": tc.chat, "text": "收到", "idempotency_key": []string{"one", "two", "three"}[i]}, sessionmcp.AgentPurpose)
		if e != nil || result == nil || result.IsError != tc.pending {
			t.Fatalf("case %d: %+v %v", i, result, e)
		}
		want := before + 1
		if tc.pending {
			want = before
		}
		if calls.Load() != want {
			t.Fatalf("case %d provider calls %d want %d", i, calls.Load(), want)
		}
	}
	approvals, err := store.List(ctx, owner, "worker-session")
	wantApprovals := 2
	if merged {
		wantApprovals = 3
	}
	if err != nil || len(approvals) != wantApprovals {
		t.Fatalf("cross/private approval records: %+v %v", approvals, err)
	}
	for _, approval := range approvals {
		if len(approval.Call.Origin.Materials) != 1 || approval.Call.Origin.Materials[0] != source.Materials[0] {
			t.Fatalf("confirmation card changed trigger materials: %+v", approval.Call.Origin.Materials)
		}
	}

}
