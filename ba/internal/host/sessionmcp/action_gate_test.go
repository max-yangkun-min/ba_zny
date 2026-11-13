package sessionmcp

import (
	"context"
	"database/sql"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/db"
	"github.com/blade-hq/blade-agent/ba/internal/host/actiongate"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	_ "modernc.org/sqlite"
)

func TestMailApprovalGateBeforeProviderAcrossDispatchPaths(t *testing.T) {
	for _, tc := range []struct {
		name, rule, kind, tool, original, plugin           string
		private, pending, rejected, legacy, mixed, unknown bool
		history                                            bool
	}{
		{name: "github-owner-ask", plugin: "github", rule: "ask", kind: "owner", tool: "get_me", pending: true},
		{name: "external-approved-read", rule: "ask", kind: "external", tool: "message_get", pending: true},
		{name: "owner-with-unrelated-unverified-history", rule: "allow", kind: "owner", tool: "message_send", legacy: true},
		{name: "owner-ask", rule: "ask", kind: "owner", tool: "message_send", pending: true},
		{name: "external-allow-cross-place", rule: "allow", kind: "external", tool: "message_send", pending: true},
		{name: "owner-allow", rule: "allow", kind: "owner", tool: "message_send"},
		{name: "owner-reply-allow", rule: "allow", kind: "owner", tool: "message_reply"},
		{name: "owner-private-reply-allow", rule: "allow", kind: "owner", tool: "message_reply", private: true},
		{name: "owner-reply-ask-needs-explicit-recipient", rule: "ask", kind: "owner", tool: "message_reply", rejected: true},
		{name: "external-unverified-thread-needs-preview", rule: "allow", kind: "external", tool: "message_reply", original: "original", rejected: true},
		{name: "external-other-reply-needs-preview", rule: "allow", kind: "external", tool: "message_reply", original: "other", rejected: true},
		{name: "external-private-original-reply-needs-preview", rule: "allow", kind: "external", tool: "message_reply", original: "original", private: true, rejected: true},
		{name: "feishu-mixed-history-cannot-grant-original-place", plugin: "feishu", rule: "allow", kind: "external", tool: "message_send", original: "original", mixed: true, pending: true},
		{name: "feishu-unknown-trigger-has-no-original-place-permission", plugin: "feishu", rule: "allow", kind: "external", tool: "message_send", original: "original", unknown: true, pending: true},
		{name: "feishu-previous-chat-history-original", plugin: "feishu", rule: "allow", kind: "external", tool: "message_send", original: "original", history: true},
		{name: "feishu-previous-chat-history-private", plugin: "feishu", rule: "allow", kind: "external", tool: "message_send", original: "original", history: true, private: true, pending: true},
		{name: "feishu-original-chat", plugin: "feishu", rule: "allow", kind: "external", tool: "message_send", original: "original"},
		{name: "feishu-cross-chat", plugin: "feishu", rule: "allow", kind: "external", tool: "message_send", pending: true},
		{name: "feishu-private-original-chat", plugin: "feishu", rule: "allow", kind: "external", tool: "message_send", original: "original", private: true, pending: true},
		{name: "feishu-original-chat-ask", plugin: "feishu", rule: "ask", kind: "external", tool: "message_send", original: "original", pending: true},
		{name: "feishu-owner-ask", plugin: "feishu", rule: "ask", kind: "owner", tool: "message_send", pending: true},
		{name: "feishu-modern-original-chat", plugin: "feishu", rule: "allow", kind: "external", tool: "im_messages_create", original: "original"},
		{name: "feishu-modern-cross-chat", plugin: "feishu", rule: "allow", kind: "external", tool: "im_messages_create", pending: true},
		{name: "feishu-modern-private-original-chat", plugin: "feishu", rule: "allow", kind: "external", tool: "im_messages_create", original: "original", private: true, pending: true},
		{name: "feishu-modern-original-chat-ask", plugin: "feishu", rule: "ask", kind: "external", tool: "im_messages_create", original: "original", pending: true},
		{name: "feishu-modern-unknown-origin", plugin: "feishu", rule: "allow", kind: "external", tool: "im_messages_create", original: "original", unknown: true, pending: true},
		{name: "feishu-original-reply", plugin: "feishu", rule: "allow", kind: "external", tool: "message_reply", original: "original"},
	} {
		for _, purpose := range []Purpose{AgentPurpose, WebPurpose} {
			t.Run(tc.name+"/"+string(purpose), func(t *testing.T) {
				dsn, e := db.SQLiteDSN(filepath.Join(t.TempDir(), "gate.db"))
				if e != nil {
					t.Fatal(e)
				}
				database, e := sql.Open("sqlite", dsn)
				if e != nil {
					t.Fatal(e)
				}
				defer database.Close()
				database.SetMaxOpenConns(1)
				if _, e = database.Exec(actiongate.Schema); e != nil {
					t.Fatal(e)
				}
				store := &actiongate.Store{DB: database, CipherKey: []byte(strings.Repeat("k", 32))}
				plugin := "netease-mail"
				if tc.plugin != "" {
					plugin = tc.plugin
				}
				origin := actiongate.Origin{ID: "root", Kind: tc.kind}
				if tc.original != "" {
					origin.Places = []actiongate.Place{{Connector: plugin, Connection: "conn", App: "app", Conversation: "thread", Message: tc.original}}
				}
				if tc.history {
					if e = store.Register(context.Background(), "alice", actiongate.Origin{ID: "history", Kind: "external", Places: []actiongate.Place{{Connector: plugin, Connection: "conn", App: "app", Conversation: "old-chat"}}}); e != nil {
						t.Fatal(e)
					}
					// Unrelated roots are stored but never bound to this request.
				}
				if tc.unknown {
					if e = store.Register(context.Background(), "alice", actiongate.Origin{ID: "unknown", Kind: "external"}); e != nil {
						t.Fatal(e)
					}

				}
				if tc.mixed {
					origin.Places = append(origin.Places, actiongate.Place{Connector: plugin, Connection: "conn", App: "app", Conversation: "another-chat", Message: "another-message"})
				}
				if e = store.Register(context.Background(), "alice", origin); e != nil {
					t.Fatal(e)
				}
				ids := []string{"root"}
				if tc.unknown {
					ids = append(ids, "unknown")
				}
				if e = store.Bind(context.Background(), "alice", "session", "request", ids); e != nil {
					t.Fatal(e)
				}
				if _, e = database.Exec(`CREATE TABLE prepared_chat_requests(session_id TEXT,client_request_id TEXT,item_id TEXT,payload TEXT); CREATE TABLE queued_chat_messages(id TEXT,session_id TEXT,execution_id TEXT,target_run_id TEXT,client_request_id TEXT); INSERT INTO prepared_chat_requests VALUES('session','request','item','{}'); INSERT INTO queued_chat_messages VALUES('item','session','execution',NULL,'request');`); e != nil {
					t.Fatal(e)
				}
				if tc.legacy {
					if _, e = database.Exec("INSERT INTO queued_chat_messages VALUES('old-item','session','old-execution',NULL,'old-request')"); e != nil {
						t.Fatal(e)
					}
				}
				if e = store.ConfirmPrepared(context.Background(), database, "alice", "session", "request", "item"); e != nil {
					t.Fatal(e)
				}
				if tc.private {
					if e = store.MarkPrivate(context.Background(), "alice", "session", "request"); e != nil {
						t.Fatal(e)
					}
				}
				var calls atomic.Int32
				remoteServer := mcp.NewServer(&mcp.Implementation{Name: "mail-fixture", Version: "1"}, nil)
				for _, name := range []string{"message_send", "message_reply", "im_messages_create", "message_get", "get_me"} {
					remoteServer.AddTool(&mcp.Tool{Name: name, InputSchema: map[string]any{"type": "object"}}, func(context.Context, *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
						calls.Add(1)
						return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: "provider accepted"}}}, nil
					})
				}
				remote := httptest.NewServer(mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return remoteServer }, &mcp.StreamableHTTPOptions{JSONResponse: true}))
				defer remote.Close()
				authority := &managedTestAuthority{httpTestAuthority: httpTestAuthority{admitted: Admission{ID: "mail", Plugin: "connector.builtin." + plugin, Server: "mail", Transport: "streamable-http", URL: remote.URL, Connector: &ConnectorDefinition{}, DeploymentEndpoint: true, PublicBinding: &PublicBinding{ConnectionID: "conn", AppID: "app", AccountLabel: "owner@example.test"}, FixedArguments: map[string]any{"connection_id": "conn"}, RuleValues: map[string]string{"message_send": tc.rule, "message_reply": tc.rule, "im_messages_create": tc.rule, "message_get": tc.rule, "get_me": tc.rule}}}}
				d := NewDispatcher(authority, HTTPConnector)
				defer d.Close()
				d.Actions = store
				ctx := WithInvocation(context.Background(), Invocation{ExecutionID: "execution", RequestID: "request", ToolCallID: "call"})
				args := map[string]any{"to": []string{"target@example.test"}, "subject": "test", "body": "frozen body", "request_id": "send-once", "id": "original"}
				if plugin == "feishu" {
					args = map[string]any{"chat_id": "thread", "text": "frozen body", "idempotency_key": "send-once", "message_id": "original"}
				}
				if tc.tool == "im_messages_create" {
					args = map[string]any{"params": map[string]any{"receive_id_type": "chat_id"}, "data": map[string]any{"receive_id": "thread", "msg_type": "text", "content": "{\"text\":\"frozen body\"}"}, "request_id": "send-once"}
				}
				result, e := d.AdmitAndDispatch(ctx, Identity{"alice", "session"}, "mail", tc.tool, args, purpose)
				if tc.rejected {
					if e == nil || !strings.Contains(e.Error(), "message_send") {
						t.Fatalf("need explicit recipient guidance: %v", e)
					}
				} else if e != nil {
					t.Fatal(e)
				}
				if tc.pending {
					if result == nil || !result.IsError || !strings.Contains(NormalizeResult(result).Output, "尚未执行") {
						t.Fatalf("pending: %+v", result)
					}
				}
				want := int32(1)
				if tc.pending || tc.rejected {
					want = 0
				}
				if purpose == AgentPurpose {
					programmed, programErr := d.RunProgram(ctx, Identity{"alice", "session"}, "mail", tc.tool, args)
					if tc.rejected {
						if programErr == nil {
							t.Fatal("program bypassed preview rejection")
						}
					} else if programErr != nil || programmed.IsError != tc.pending {
						t.Fatalf("program result: %+v %v", programmed, programErr)
					}
					want *= 2
				}
				if calls.Load() != want {
					t.Fatalf("provider called %d want %d", calls.Load(), want)
				}
				if tc.pending {
					pending, e := store.List(ctx, "alice", "session")
					if e != nil || len(pending) != 1 {
						t.Fatal(pending, e)
					}
					a := pending[0]
					if plugin == "feishu" {
						if a.Call.Preview.Account != "owner@example.test" {
							t.Fatalf("lost managed bot name: %q", a.Call.Preview.Account)
						}
						// A card frozen before the display fix remains readable, but
						// must not authorize a differently rendered preview after it.
						legacyCall := a.Call
						legacyCall.ToolCall = "legacy-call"
						legacyCall.Preview.Account = "飞书机器人 app"
						legacy, err := store.Check(ctx, legacyCall, "ask", true, false, nil, nil)
						if err != nil || legacy == nil {
							t.Fatal(legacy, err)
						}
						if _, err = store.Decide(ctx, "alice", "alice", legacy.ID, actiongate.Decision{Revision: legacy.Revision, Digest: legacy.Digest, Request: "legacy-decision", Approve: true}, time.Now()); err != nil {
							t.Fatal(err)
						}
						claimed, err := store.Claim(ctx, "alice", legacy.ID, "connector", time.Now())
						if err != nil || claimed == nil {
							t.Fatal(claimed, err)
						}
						legacyCtx := WithInvocation(ctx, Invocation{ExecutionID: "execution", RequestID: "request", ToolCallID: "legacy-call"})
						if _, err = d.AdmitAndDispatch(WithApprovedAction(legacyCtx, *claimed), Identity{"alice", "session"}, "mail", tc.tool, args, purpose); err == nil || !strings.Contains(err.Error(), "重新申请") || calls.Load() != 0 {
							t.Fatalf("legacy card bypassed frozen preview: %v calls=%d", err, calls.Load())
						}
					}
					_, e = store.Decide(ctx, "alice", "alice", a.ID, actiongate.Decision{Revision: a.Revision, Digest: a.Digest, Request: "owner-message", Approve: true}, time.Now())
					if e != nil {
						t.Fatal(e)
					}
					claimed, e := store.Claim(ctx, "alice", a.ID, "connector", time.Now())
					if e != nil || claimed == nil {
						t.Fatal(claimed, e)
					}
					approvedCtx := WithApprovedAction(ctx, *claimed)
					if plugin == "feishu" {
						authority.admitted.PublicBinding.AppID = "another-app"
						if _, err := d.AdmitAndDispatch(approvedCtx, Identity{"alice", "session"}, "mail", tc.tool, args, purpose); err == nil || !strings.Contains(err.Error(), "重新申请") || calls.Load() != 0 {
							t.Fatalf("changed app bypassed frozen identity: %v calls=%d", err, calls.Load())
						}
						authority.admitted.PublicBinding.AppID = "app"
					}
					actual, e := d.AdmitAndDispatch(approvedCtx, Identity{"alice", "session"}, "mail", tc.tool, args, purpose)
					if e != nil || actual.IsError || calls.Load() != 1 {
						t.Fatalf("approved exact dispatch: %+v %v calls=%d", actual, e, calls.Load())
					}
					if tc.tool == "message_get" {
						source, e := store.Resolve(ctx, "alice", "session", "request")
						if e != nil || !source.Private {
							t.Fatal("approved read lost private taint", source, e)
						}
					}
					if _, e = d.AdmitAndDispatch(approvedCtx, Identity{"alice", "session"}, "mail", tc.tool, args, purpose); e == nil || calls.Load() != 1 {
						t.Fatal("approval reused", e, calls.Load())
					}
				}
			})
		}
	}
}
