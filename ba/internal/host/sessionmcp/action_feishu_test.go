package sessionmcp

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/actiongate"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestFeishuApprovalFreezesDestinationOnlyWhenNeeded(t *testing.T) {
	for _, tc := range []struct {
		name, tool, target, lookup, label string
		failed, exempt, owner, legacy     bool
	}{
		{name: "cross-chat", tool: "message_send", target: "oc_destination", lookup: "im_chats_get", label: "财务审批群"},
		{name: "owner-ask", tool: "message_send", target: "oc_destination", lookup: "im_chats_get", label: "财务审批群", owner: true},
		{name: "old-pending", tool: "message_send", target: "oc_destination", lookup: "im_chats_get", legacy: true},
		{name: "owner-allow-no-lookup", tool: "message_send", target: "oc_destination", lookup: "im_chats_get", owner: true, exempt: true},
		{name: "person", tool: "message_send", target: "ou_destination", lookup: "users_get", label: "王小明"},
		{name: "native-chat", tool: "im_messages_create", target: "oc_destination", lookup: "im_chats_get", label: "财务审批群"},
		{name: "native-person", tool: "im_messages_create", target: "ou_destination", lookup: "users_get", label: "王小明"},
		{name: "lookup-denied", tool: "message_send", target: "oc_destination", lookup: "im_chats_get", failed: true},
		{name: "original-place-no-lookup", tool: "message_send", target: "oc_destination", lookup: "im_chats_get", exempt: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			database, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "approval.db"))
			if err != nil {
				t.Fatal(err)
			}
			defer database.Close()
			database.SetMaxOpenConns(1)
			if _, err = database.Exec(actiongate.Schema + `CREATE TABLE queued_chat_messages(id TEXT,session_id TEXT,client_request_id TEXT,execution_id TEXT,target_run_id TEXT); CREATE TABLE prepared_chat_requests(session_id TEXT,client_request_id TEXT,item_id TEXT,payload TEXT);`); err != nil {
				t.Fatal(err)
			}
			store := &actiongate.Store{DB: database, CipherKey: []byte(strings.Repeat("k", 32))}
			if _, err = database.Exec(`INSERT INTO prepared_chat_requests VALUES('session','request','item','{}'); INSERT INTO queued_chat_messages VALUES('item','session','request','execution',NULL);`); err != nil {
				t.Fatal(err)
			}
			ctx := WithInvocation(context.Background(), Invocation{RequestID: "request", ExecutionID: "execution", ToolCallID: "call"})
			if tc.exempt && !tc.owner {
				if err = store.Bind(ctx, "alice", "session", "request", []string{"root"}, actiongate.Origin{ID: "root", Kind: "external", Places: []actiongate.Place{{Connector: "feishu", Connection: "conn", App: "app", Conversation: tc.target}}}); err != nil {
					t.Fatal(err)
				}
			}
			if tc.owner {
				if err = store.ConfirmOwnerPrepared(ctx, database, "alice", "session", "request", "item"); err != nil {
					t.Fatal(err)
				}
			} else if tc.exempt {
				if err = store.ConfirmPrepared(ctx, database, "alice", "session", "request", "item"); err != nil {
					t.Fatal(err)
				}
			}
			var lookups atomic.Int32
			remoteServer := mcp.NewServer(&mcp.Implementation{Name: "feishu-fixture", Version: "1"}, nil)
			remoteServer.AddTool(&mcp.Tool{Name: tc.lookup, InputSchema: map[string]any{"type": "object"}}, func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
				lookups.Add(1)
				var args map[string]any
				if err := json.Unmarshal(req.Params.Arguments, &args); err != nil {
					t.Fatal(err)
				}
				scope, _ := args["reference_scope"].(map[string]any)
				if args["connection_id"] != "conn" || scope["connection_id"] != "conn" || scope["app_id"] != "app" {
					t.Errorf("wrong trusted binding: %v", args)
				}
				if tc.lookup == "im_chats_get" {
					if args["params"].(map[string]any)["chat_id"] != tc.target {
						t.Error(args)
					}
				} else if args["user_id"] != tc.target {
					t.Error(args)
				}
				// A single SQL connection proves the remote lookup runs outside the owner transaction.
				if _, err := database.ExecContext(ctx, "SELECT 1"); err != nil {
					t.Error(err)
				}
				if tc.failed {
					return &mcp.CallToolResult{IsError: true, Content: []mcp.Content{&mcp.TextContent{Text: "permission denied"}}}, nil
				}
				data := map[string]any{"name": tc.label}
				if tc.lookup == "users_get" {
					data = map[string]any{"user": data}
				}
				payload := map[string]any{"ok": true, "data": map[string]any{"code": 0, "data": data}}
				if tc.tool == "im_messages_create" {
					return &mcp.CallToolResult{StructuredContent: payload}, nil
				}
				raw, _ := json.Marshal(payload)
				return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: string(raw)}}}, nil
			})
			remote := httptest.NewServer(mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return remoteServer }, &mcp.StreamableHTTPOptions{JSONResponse: true}))
			defer remote.Close()
			a := Admission{ID: "feishu", Plugin: "connector.builtin.feishu", Transport: "streamable-http", URL: remote.URL, DeploymentEndpoint: true, Connector: &ConnectorDefinition{}, PublicBinding: &PublicBinding{ConnectionID: "conn", AppID: "app", AccountLabel: "办公助手"}, FixedArguments: map[string]any{"connection_id": "conn"}, RuleValues: map[string]string{tc.tool: "allow"}}
			if tc.owner && !tc.exempt {
				a.RuleValues[tc.tool] = "ask"
			}
			d := NewDispatcher(&managedTestAuthority{httpTestAuthority: httpTestAuthority{admitted: a}}, HTTPConnector)
			defer d.Close()
			d.Actions = store
			args := map[string]any{"chat_id": tc.target, "text": "完整内容"}
			if strings.HasPrefix(tc.target, "ou_") {
				delete(args, "chat_id")
				args["user_id"] = tc.target
			}
			if tc.tool == "im_messages_create" {
				kind := "chat_id"
				if strings.HasPrefix(tc.target, "ou_") {
					kind = "open_id"
				}
				args = map[string]any{"params": map[string]any{"receive_id_type": kind}, "data": map[string]any{"receive_id": tc.target, "msg_type": "text", "content": "{\"text\":\"完整内容\"}"}}
			}
			if tc.legacy {
				var preview actiongate.Preview
				feishuAction(a, tc.tool, args, &preview)
				_, err = store.Check(ctx, actiongate.Call{Owner: "alice", Session: "session", Request: "request", Execution: "execution", ToolCall: "call", Adapter: "connector", Source: a.ID, Tool: tc.tool, Arguments: args, ConnectionStamp: connectionStamp(a), Preview: preview}, "ask", true, false, nil, nil)
				if err != nil {
					t.Fatal(err)
				}
			}
			result, err := d.checkAction(ctx, Identity{"alice", "session"}, a, tc.tool, args, AgentPurpose, nil, nil)
			if err != nil {
				t.Fatal(err)
			}
			if tc.exempt {
				if result != nil || lookups.Load() != 0 {
					t.Fatalf("exempt queried provider: %v %d", result, lookups.Load())
				}
				return
			}
			if result == nil || !result.IsError {
				t.Fatal("missing confirmation", result)
			}
			rows, err := store.List(ctx, "alice", "session")
			if err != nil || len(rows) != 1 {
				t.Fatal(rows, err)
			}
			pending := rows[0]
			raw, _ := json.Marshal(pending.Call.Preview)
			var preview map[string]any
			_ = json.Unmarshal(raw, &preview)
			labels, _ := preview["to_labels"].([]any)
			wantLookups := int32(1)
			if tc.legacy {
				wantLookups = 0
			}
			if (!tc.legacy && (len(labels) != 1 || labels[0] != tc.label)) || lookups.Load() != wantLookups {
				t.Fatalf("destination not frozen: %s lookups=%d", raw, lookups.Load())
			}
			if len(pending.Call.Preview.ToLabels) > 0 {
				changed := pending.Call
				changed.Preview.ToLabels = []string{"另一个群"}
				if actiongate.ActionDigest(changed) == pending.Digest {
					t.Fatal("display names excluded from frozen digest")
				}
			}
			// Retries and execution must reuse the frozen name, even after a rename/failure.
			if _, err = d.checkAction(ctx, Identity{"alice", "session"}, a, tc.tool, args, AgentPurpose, nil, nil); err != nil || lookups.Load() != wantLookups {
				t.Fatalf("retry: %v lookups=%d", err, lookups.Load())
			}
			if _, err = store.Decide(ctx, "alice", "alice", pending.ID, actiongate.Decision{Revision: pending.Revision, Digest: pending.Digest, Request: "decision", Approve: true}, time.Now()); err != nil {
				t.Fatal(err)
			}
			claimed, err := store.Claim(ctx, "alice", pending.ID, "connector", time.Now())
			if err != nil || claimed == nil {
				t.Fatal(claimed, err)
			}
			if _, err = d.checkAction(WithApprovedAction(ctx, *claimed), Identity{"alice", "session"}, a, tc.tool, args, AgentPurpose, nil, nil); err != nil || lookups.Load() != wantLookups {
				t.Fatalf("execution: %v lookups=%d", err, lookups.Load())
			}
			changedArgs := map[string]any{"chat_id": "oc_other", "text": "完整内容"}
			if _, err = d.checkAction(WithApprovedAction(ctx, *claimed), Identity{"alice", "session"}, a, tc.tool, changedArgs, AgentPurpose, nil, nil); err == nil {
				t.Fatal("changed target bypassed frozen digest")
			}

		})
	}
}

func TestFeishuOriginalPersonRequiresTrustedPrivateConversation(t *testing.T) {
	a := Admission{PublicBinding: &PublicBinding{ConnectionID: "conn", AppID: "app"}}
	for _, tool := range []string{"message_send", "im_messages_create"} {
		args := map[string]any{"user_id": "ou_person", "text": "收到"}
		if tool == "im_messages_create" {
			args = map[string]any{"params": map[string]any{"receive_id_type": "open_id"}, "data": map[string]any{"receive_id": "ou_person", "msg_type": "text", "content": "{\"text\":\"收到\"}"}}
		}
		var preview actiongate.Preview
		_, _, _, original, err := feishuAction(a, tool, args, &preview)
		if err != nil {
			t.Fatal(err)
		}
		for _, tc := range []struct {
			name, chatType, sender, connection string
			want                               bool
		}{
			{"same-person-private", "p2p", "ou_person", "conn", true},
			{"same-person-group", "group", "ou_person", "conn", false},
			{"other-person-private", "p2p", "ou_other", "conn", false},
			{"other-connection", "p2p", "ou_person", "other", false},
		} {
			t.Run(tool+"/"+tc.name, func(t *testing.T) {
				var p actiongate.Place
				// Decode the public contract so the regression also fails before the field exists.
				p = actiongate.Place{Connector: "feishu", Connection: tc.connection, App: "app", Conversation: "oc_chat", Sender: tc.sender}
				raw := map[string]any{"bound": true, "places": []any{map[string]any{"connector": p.Connector, "connection": p.Connection, "app": p.App, "conversation": p.Conversation, "sender": p.Sender, "conversation_type": tc.chatType}}}
				encoded, _ := json.Marshal(raw)
				var source actiongate.Source
				_ = json.Unmarshal(encoded, &source)
				if got := original(source); got != tc.want {
					t.Fatalf("original=%v want %v", got, tc.want)
				}
			})
		}
	}
}

func TestFeishuActionAccountName(t *testing.T) {
	for _, tc := range []struct {
		name, app, label, want string
	}{
		{"named-bot", "cli_aa61d8e689f8dbf1", "财务助手", "财务助手"},
		{"missing-name", "cli_aa61d8e689f8dbf1", "", "飞书机器人"},
		{"blank-name", "cli_aa61d8e689f8dbf1", "  \t", "飞书机器人"},
		{"missing-app", "", "财务助手", "财务助手"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := Admission{PublicBinding: &PublicBinding{ConnectionID: "conn", AppID: tc.app, AccountLabel: tc.label}}
			for name, args := range map[string]map[string]any{
				"message_send":       {"chat_id": "chat", "text": "hello"},
				"message_reply":      {"message_id": "message", "text": "hello"},
				"im_messages_create": {"params": map[string]any{"receive_id_type": "chat_id"}, "data": map[string]any{"receive_id": "chat", "msg_type": "text", "content": `{"text":"hello"}`}},
			} {
				preview := actiongate.Preview{Account: tc.label}
				feishuAction(a, name, args, &preview)
				if preview.Account != tc.want {
					t.Errorf("%s account = %q, want %q", name, preview.Account, tc.want)
				}
			}
		})
	}
}
