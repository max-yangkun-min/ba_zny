package tools

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/alicebob/miniredis/v2"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/redis/go-redis/v9"
)

type messageNameAuthority struct{ admitted sessionmcp.Admission }

func (a messageNameAuthority) List(context.Context, sessionmcp.Identity) ([]sessionmcp.Entry, error) {
	return []sessionmcp.Entry{{ID: a.admitted.ID}}, nil
}
func (a messageNameAuthority) Admit(_ context.Context, id sessionmcp.Identity, source string, _ sessionmcp.Purpose) (sessionmcp.Admission, error) {
	if id.UserID != "alice" || id.SessionID != "s1" || source != a.admitted.ID {
		return sessionmcp.Admission{}, errors.New("wrong authority")
	}
	return a.admitted, nil
}
func (messageNameAuthority) Expire(context.Context, sessionmcp.Identity, sessionmcp.Admission) error {
	return nil
}

type messageNameModel struct {
	name  string
	calls int
	tools []json.RawMessage
	t     *testing.T
}

func (m *messageNameModel) Complete(_ context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	m.calls++
	expectedJSON, _ := json.Marshal(m.tools)
	var expected []any
	_ = json.Unmarshal(expectedJSON, &expected)
	if len(req.Tools) != len(expected)+2 {
		m.t.Error("unexpected number of advertised schemas")
	} else {
		canonical, _ := json.Marshal(expected)
		actual, _ := json.Marshal(req.Tools[:len(expected)])
		if string(actual) != string(canonical) {
			m.t.Error("advertised provider schemas were rewritten")
		}
	}
	if m.calls > 1 {
		return llm.Message{Role: "assistant", Content: "done"}, nil
	}
	call := llm.ToolCall{ID: "send-call", Type: "function"}
	call.Function.Name = m.name
	call.Function.Arguments = `{"requestId":"original-request-123","text":"原始回复"}`
	return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}}, nil
}

// Exercise the actual root run, runtime dispatcher, gateway and HTTP MCP, so a
// recovered model spelling cannot bypass the original source or alter requestId.
func TestMCPNameRootRunReachesPAHTTPExactlyOnce(t *testing.T) {
	const canonical = "mcp_personal-assistant__send_user_message"
	for _, tc := range []struct {
		name, wire, tool string
		extra            map[string]string
		disabled         []string
		allowed          bool
	}{
		{name: "canonical", wire: canonical, tool: "send_user_message", allowed: true},
		{name: "model underscore", wire: "mcp_personal_assistant__send_user_message", tool: "send_user_message", allowed: true},
		{name: "other registered PA tool", wire: "mcp_personal_assistant__delegate_task", tool: "delegate_task", allowed: true},
		{name: "disabled runtime", wire: "mcp_personal_assistant__send_user_message", tool: "send_user_message", disabled: []string{"mcp_personal-assistant:send_user_message"}},
		{name: "unknown", wire: "mcp_personal_assistant__unregistered", tool: "send_user_message"},
		{name: "collision", wire: "mcp_a_b_c__send", tool: "send_user_message", extra: map[string]string{"mcp_a-b_c__send": "mcp_personal-assistant:send_user_message", "mcp_a_b-c__send": "mcp_other:send"}},
		{name: "non MCP runtime", wire: "mcp_control_tool", tool: "send_user_message", extra: map[string]string{"mcp_control-tool": "builtin:Write"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			pa := mcp.NewServer(&mcp.Implementation{Name: "fake-pa", Version: "1"}, nil)
			var received atomic.Int32
			for _, name := range []string{"send_user_message", "delegate_task"} {
				name := name
				pa.AddTool(&mcp.Tool{Name: name, InputSchema: map[string]any{"type": "object"}}, func(_ context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
					received.Add(1)
					var args map[string]any
					if err := json.Unmarshal(req.Params.Arguments, &args); err != nil {
						t.Error(err)
					}
					if name != tc.tool || !reflect.DeepEqual(args, map[string]any{"requestId": "original-request-123", "text": "原始回复"}) {
						t.Errorf("PA got tool=%s args=%v", name, args)
					}
					return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: "delivered"}}}, nil
				})
			}
			remote := httptest.NewServer(mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return pa }, &mcp.StreamableHTTPOptions{JSONResponse: true}))
			defer remote.Close()
			domain := sessionmcp.NewDispatcher(messageNameAuthority{sessionmcp.Admission{ID: "session:personal-assistant", Transport: "streamable-http", URL: remote.URL}}, func(ctx context.Context, id sessionmcp.Identity, admitted sessionmcp.Admission) (*mcp.ClientSession, error) {
				// The isolated authority explicitly grants this ephemeral loopback
				// endpoint; production network policy is tested by sessionmcp.
				return sessionmcp.InvocationClient(id, admitted).Connect(ctx, &mcp.StreamableClientTransport{Endpoint: admitted.URL, HTTPClient: remote.Client(), MaxRetries: -1}, nil)
			})
			defer domain.Close()
			var gatewayCalls atomic.Int32
			gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/api/internal/runner/hooks" {
					_, _ = w.Write([]byte(`{"configs":[]}`))
					return
				}
				gatewayCalls.Add(1)
				if r.URL.Path != "/api/internal/runner/plugins/run" {
					t.Error("unexpected path", r.URL.Path)
				}
				var body struct {
					Source, Tool string
					Arguments    map[string]any
				}
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Error(err)
				}
				if body.Source != "session:personal-assistant" {
					t.Error("source rewritten", body.Source)
				}
				result, err := domain.AdmitAndDispatch(r.Context(), sessionmcp.Identity{UserID: "alice", SessionID: "s1"}, body.Source, body.Tool, body.Arguments, sessionmcp.AgentPurpose)
				if err != nil {
					t.Error(err)
					http.Error(w, "dispatch failed", 500)
					return
				}
				_ = json.NewEncoder(w).Encode(sessionmcp.NormalizeResult(result))
			}))
			defer gateway.Close()
			api, err := serverapi.New(gateway.URL, make([]byte, 32))
			if err != nil {
				t.Fatal(err)
			}
			api.EnablePluginGateway(gateway.URL)
			db := miniredis.RunT(t)
			client := redis.NewClient(&redis.Options{Addr: db.Addr()})
			defer client.Close()
			queue := runner.Redis{Client: client}
			if err = queue.Init(ctx); err != nil {
				t.Fatal(err)
			}
			workspace := t.TempDir()
			for _, dir := range []string{".blade/history", "workspace"} {
				if err = os.MkdirAll(filepath.Join(workspace, "s1", dir), 0700); err != nil {
					t.Fatal(err)
				}
			}
			registered := map[string]string{canonical: "mcp_personal-assistant:send_user_message", "mcp_personal-assistant__delegate_task": "mcp_personal-assistant:delegate_task"}
			for k, v := range tc.extra {
				registered[k] = v
			}
			definition := json.RawMessage(`{"type":"function","function":{"name":"` + canonical + `","parameters":{"type":"object"}}}`)
			spec := serverapi.RunSpec{SessionID: "s1", UserID: "alice", Mode: "executing", Provider: serverapi.Provider{Model: "test"}, MaxTurns: 2, ToolNames: registered, DisableTools: tc.disabled, Tools: []json.RawMessage{definition}}
			spec.Raw, _ = json.Marshal(spec)
			model := &messageNameModel{name: tc.wire, tools: spec.Tools, t: t}
			engine := loop.Engine{Redis: queue, Server: artifactEngineServer{Client: api, spec: spec}, Model: model, Workspace: workspace, RunnerID: "runner", UserLimit: 1, NewTools: func(_ context.Context, current serverapi.RunSpec, _ serverapi.Credential, _ map[string]string) (loop.Tool, error) {
				return &Dispatcher{api: api, lookup: serverapi.Lookup{SessionID: "s1", UserID: "alice"}, spec: current, execution: &planWriteEnv{}}, nil
			}}
			if _, err = queue.SubmitRun(ctx, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "name-run", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"send reply"`)}}); err != nil {
				t.Fatal(err)
			}
			claims, err := queue.ClaimNew(ctx, "runner", 1)
			if err != nil || len(claims) != 1 {
				t.Fatal(claims, err)
			}
			if err = engine.Run(ctx, claims[0]); err != nil {
				t.Fatal(err)
			}
			want := int32(0)
			if tc.allowed {
				want = 1
			}
			if received.Load() != want || gatewayCalls.Load() != want {
				t.Fatalf("PA=%d gateway=%d want=%d", received.Load(), gatewayCalls.Load(), want)
			}
			entries, err := sessions.Read(filepath.Join(workspace, "s1/.blade/history/session.jsonl"))
			if err != nil {
				t.Fatal(err)
			}
			found := false
			for _, entry := range entries {
				if entry.Kind == "message" && strings.Contains(string(entry.Message), `"tool_call_id":"send-call"`) {
					found = true
					var message struct {
						IsError bool `json:"_error"`
					}
					if err := json.Unmarshal(entry.Message, &message); err != nil {
						t.Fatal(err)
					}
					if message.IsError == tc.allowed {
						t.Fatal("wrong dispatch outcome", string(entry.Message))
					}
				}
			}
			if !found {
				t.Fatal("missing durable tool result")
			}
		})
	}
}
