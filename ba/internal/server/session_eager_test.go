package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/lazytools"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	_ "modernc.org/sqlite"
)

// Exercise the persisted session policy, runner spec, outgoing model request
// and real MCP calls together. The remote model and personal-agent are local
// HTTP fixtures so this regression runs offline without production accounts.
func TestSessionEagerToolsReachModelAndCallMCP(t *testing.T) {
	ctx := context.Background()
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, query := range []string{
		`CREATE TABLE users(id TEXT,org_id TEXT)`,
		`CREATE TABLE sessions(id TEXT,user_id TEXT,plugin_selection TEXT,disable_tools_json TEXT)`,
		`INSERT INTO users VALUES('alice','org'),('bob','org')`,
		`INSERT INTO sessions VALUES('main','alice','[]',NULL),('worker','alice','[]',NULL)`,
	} {
		if _, err := db.Exec(query); err != nil {
			t.Fatal(err)
		}
	}
	workspace := t.TempDir()
	remote := mcp.NewServer(&mcp.Implementation{Name: "personal-assistant", Version: "1"}, nil)
	var calls atomic.Int32
	for _, name := range []string{"send_user_message", "delegate_task", "append_task", "stop_task"} {
		mcp.AddTool(remote, &mcp.Tool{Name: name, Description: name}, func(_ context.Context, request *mcp.CallToolRequest, args struct {
			Text string `json:"text"`
		}) (*mcp.CallToolResult, any, error) {
			calls.Add(1)
			return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: "delivered"}}}, nil, nil
		})
	}
	mcpServer := httptest.NewServer(mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return remote }, &mcp.StreamableHTTPOptions{JSONResponse: true}))
	defer mcpServer.Close()
	write := func(session, file string, value any) {
		t.Helper()
		dir := filepath.Join(workspace, ".resource-meta", session)
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		raw, _ := json.Marshal(value)
		if err := os.WriteFile(filepath.Join(dir, file), raw, 0600); err != nil {
			t.Fatal(err)
		}
	}
	const secret = "synthetic-session-secret"
	var catalog []*mcp.Tool
	for _, name := range []string{"send_user_message", "delegate_task", "append_task", "stop_task"} {
		catalog = append(catalog, &mcp.Tool{Name: name, Description: "private " + secret, InputSchema: map[string]any{"type": "object", "properties": map[string]any{"text": map[string]any{"type": "string", "description": "example " + secret}}, "required": []string{"text"}}})
	}
	for _, session := range []string{"main", "worker"} {
		include := []string{"send_user_message", "delegate_task", "append_task", "stop_task"}
		if session == "worker" {
			include = include[:1]
		}
		write(session, "mcp-sources.json", []map[string]any{{"id": "personal-assistant", "url": mcpServer.URL, "exposure": "eager", "include_tools": include}})
		write(session, "mcp-credentials.json", map[string]any{"personal-assistant": secret})
		write(session, "mcp-tool-catalog.json", map[string]any{"personal-assistant": map[string]any{"tools": catalog}})
	}
	store := &sessionmcp.Store{DB: db, Workspace: workspace}
	// The production connector enforces network policy; the local fixture does
	// not need external DNS. Admission and dispatcher validation are unchanged.
	dispatcher := sessionmcp.NewDispatcher(store, func(ctx context.Context, _ sessionmcp.Identity, a sessionmcp.Admission) (*mcp.ClientSession, error) {
		return mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil).Connect(ctx, &mcp.StreamableClientTransport{Endpoint: a.URL}, nil)
	})
	defer dispatcher.Close()
	handler := &pluginDispatchHandler{DB: db, Store: store, Dispatcher: dispatcher}
	mux := http.NewServeMux()
	mux.Handle("POST /api/internal/runner/plugins/{operation}", handler)
	gateway := httptest.NewServer(mux)
	defer gateway.Close()
	python := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/internal/runner/child-spec" {
			w.Write([]byte(`{"system_prompt":"child","context_loop_name":"agent:one","context_atoms":[],"tools":[],"tool_names":{}}`))
			return
		}
		w.Write([]byte(`{"spec":{"mode":"executing","runtime_type":"sandbox","tools":[],"tool_names":{}},"atoms":[]}`))
	}))
	defer python.Close()
	client, _ := serverapi.New(python.URL, make([]byte, 32))
	client.EnablePluginGateway(gateway.URL)
	search := func(lookup serverapi.Lookup, query string, limit int, active map[string]string) ([]lazytools.Tool, error) {
		sources, err := client.LazyTools(ctx, lookup, active)
		return lazytools.Search(sources, query, limit), err
	}

	for _, session := range []string{"main", "worker"} {
		lookup := serverapi.Lookup{SessionID: session, UserID: "alice", EffectiveMode: "executing", RuntimeType: "sandbox"}
		prepared, err := client.PrepareRun(ctx, lookup)
		if err != nil {
			t.Fatal(err)
		}
		spec := prepared.Spec
		if strings.Contains(string(spec.Raw), secret) {
			t.Fatal("credential leaked into frozen run spec")
		}
		want := 4
		if session == "worker" {
			want = 1
		}
		if len(spec.Tools) != want+2 {
			t.Fatalf("%s tool list: %s", session, spec.Tools)
		}
		child, err := client.GetChildSpec(ctx, lookup, "agent:one", "hello", "")
		if err != nil || len(child.Tools) != len(spec.Tools) {
			t.Fatalf("child tools missing: %v", err)
		}
		childJSON, _ := json.Marshal(child)
		if strings.Contains(string(childJSON), secret) {
			t.Fatal("credential leaked into child spec")
		}
		model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var body struct {
				Tools []json.RawMessage `json:"tools"`
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Error(err)
			}
			bodyJSON, _ := json.Marshal(body)
			if strings.Contains(string(bodyJSON), secret) {
				t.Error("credential leaked into actual model request")
			}
			if len(body.Tools) != want+2 {
				t.Errorf("actual model tool list: %s", body.Tools)
			}
			name := ""
			for _, raw := range body.Tools {
				var definition struct {
					Function struct {
						Name       string         `json:"name"`
						Parameters map[string]any `json:"parameters"`
					} `json:"function"`
				}
				json.Unmarshal(raw, &definition)
				if strings.HasPrefix(definition.Function.Name, "mcp_") && definition.Function.Parameters["properties"] == nil {
					t.Error("MCP schema lost")
				}
				if definition.Function.Name == "mcp_personal-assistant__send_user_message" {
					name = definition.Function.Name
				}
			}
			if name == "" {
				t.Error("direct message tool missing")
			}
			json.NewEncoder(w).Encode(map[string]any{"choices": []any{map[string]any{"message": map[string]any{"role": "assistant", "tool_calls": []any{map[string]any{"id": "hello", "type": "function", "function": map[string]any{"name": name, "arguments": `{"text":"hello"}`}}}}, "finish_reason": "tool_calls"}}})
		}))
		modelTools := make([]any, len(spec.Tools))
		for i, raw := range spec.Tools {
			modelTools[i] = raw
		}
		response, err := llm.New().Complete(ctx, llm.Request{URL: model.URL, Model: "test", Tools: modelTools, ExtraBody: map[string]any{"stream": false}}, nil)
		model.Close()
		if err != nil || len(response.ToolCalls) != 1 {
			t.Fatalf("model response: %+v %v", response, err)
		}
		call := response.ToolCalls[0]
		if spec.ToolNames[call.Function.Name] != "mcp_personal-assistant:send_user_message" {
			t.Fatal("runtime mapping lost")
		}
		result, err := client.RunPlugin(ctx, lookup, map[string]any{"source": "session:personal-assistant", "tool": "send_user_message", "arguments": map[string]any{"text": "hello"}})
		if err != nil || result.IsError {
			t.Fatalf("delivery failed: %+v %v", result, err)
		}
		for _, tool := range []string{"delegate_task", "append_task", "stop_task"} {
			result, err = client.RunPlugin(ctx, lookup, map[string]any{"source": "session:personal-assistant", "tool": tool, "arguments": map[string]any{"text": "task"}})
			if session == "main" && (err != nil || result.IsError) {
				t.Fatalf("%s failed: %+v %v", tool, result, err)
			}
			if session == "worker" && err == nil && !result.IsError {
				t.Fatal("worker include_tools bypassed")
			}
		}
		var frozen serverapi.RunSpec
		if json.Unmarshal(spec.Raw, &frozen) != nil || len(frozen.Tools) != len(spec.Tools) {
			t.Fatal("history tool list differs from model")
		}
	}
	if calls.Load() != 5 {
		t.Fatalf("unexpected MCP calls: %d", calls.Load())
	}
	if _, err := store.SessionTools(ctx, sessionmcp.Identity{UserID: "bob", SessionID: "main"}); err == nil {
		t.Fatal("foreign session admitted")
	}
	mainID := sessionmcp.Identity{UserID: "alice", SessionID: "main"}
	checkCount := func(want int) sessionmcp.SessionToolDefinitions {
		t.Helper()
		definitions, err := store.SessionTools(ctx, mainID)
		if err != nil || len(definitions.Tools) != want {
			t.Fatalf("definitions=%+v err=%v want=%d", definitions, err, want)
		}
		for name := range definitions.ToolNames {
			if len(name) > 64 {
				t.Fatalf("invalid model name: %s", name)
			}
		}
		return definitions
	}
	if _, err := db.Exec(`UPDATE sessions SET disable_tools_json='["mcp_personal-assistant:send_user_message"]' WHERE id='main'`); err != nil {
		t.Fatal(err)
	}
	checkCount(3)
	disabledLookup := serverapi.Lookup{SessionID: "main", UserID: "alice", EffectiveMode: "executing", RuntimeType: "sandbox"}
	if result, err := client.RunPlugin(ctx, disabledLookup, map[string]any{"source": "session:personal-assistant", "tool": "send_user_message", "arguments": map[string]any{"text": "disabled"}}); err == nil && !result.IsError {
		t.Fatal("lazy run bypassed disabled tool selection")
	}
	entries, err := store.List(ctx, mainID)
	if err != nil || len(entries) != 1 || entries[0].Status != "可用" {
		t.Fatalf("disabled name still listed: %+v %v", entries, err)
	}
	if _, err := db.Exec(`UPDATE sessions SET disable_tools_json=NULL WHERE id='main'`); err != nil {
		t.Fatal(err)
	}
	write("main", "mcp-sources.json", []map[string]any{{"id": "personal-assistant", "url": mcpServer.URL, "exposure": "lazy"}})
	checkCount(0)
	lazyLookup := serverapi.Lookup{SessionID: "main", UserID: "alice", EffectiveMode: "executing", RuntimeType: "sandbox"}
	lazy, err := client.PrepareRun(ctx, lazyLookup)
	if err != nil {
		t.Fatal(err)
	}
	child, err := client.GetChildSpec(ctx, lazyLookup, "agent:one", "hello", "")
	if err != nil || len(lazy.Spec.Tools) != 2 || len(child.Tools) != 2 {
		t.Fatalf("lazy schema entered function list: %v", err)
	}
	for _, atoms := range [][]serverapi.Atom{lazy.Atoms, child.ContextAtoms} {
		raw, _ := json.Marshal(atoms)
		if len(atoms) == 0 || !strings.Contains(string(raw), "session:personal-assistant") || strings.Contains(string(raw), "send_user_message") || strings.Contains(string(raw), "delegate_task") || strings.Contains(string(raw), "properties") {
			t.Fatalf("lazy source catalog missing or contains tools: %+v", atoms)
		}
	}
	if err := os.Remove(filepath.Join(workspace, ".resource-meta", "main", "mcp-tool-catalog.json")); err != nil {
		t.Fatal(err)
	}
	found, err := search(lazyLookup, "send user message", 1, lazy.Spec.ToolNames)
	if err != nil || len(found) != 1 || found[0].Tool != "session:personal-assistant/send_user_message" || found[0].InputSchema == nil {
		t.Fatalf("live lazy discovery failed: %+v %v", found, err)
	}
	write("main", "mcp-tool-catalog.json", map[string]any{"personal-assistant": map[string]any{"tools": catalog}})

	// A persisted lazy snapshot cannot hide changes in the next execution.
	mcp.AddTool(remote, &mcp.Tool{Name: "new_marker", Description: "new marker"}, func(context.Context, *mcp.CallToolRequest, struct{}) (*mcp.CallToolResult, any, error) {
		return &mcp.CallToolResult{}, nil, nil
	})
	found, err = search(lazyLookup, "new_marker", 1, lazy.Spec.ToolNames)
	if err != nil || len(found) != 1 || found[0].Tool != "session:personal-assistant/new_marker" {
		t.Fatalf("persisted lazy snapshot hid live tools: %+v %v", found, err)
	}

	write("main", "mcp-sources.json", []map[string]any{{"id": "personal-assistant", "url": mcpServer.URL, "exposure": "lazy", "eager_tools": []string{"send_user_message"}}})
	checkCount(1)
	// Catalog refresh changes the next spec; priority and overflow do not
	// require a network discovery on every run.
	for i := 0; i < 40; i++ {
		name := fmt.Sprintf("tool_%02d", i)
		catalog = append(catalog, &mcp.Tool{Name: name, InputSchema: map[string]any{"type": "object"}})
		mcp.AddTool(remote, &mcp.Tool{Name: name}, func(context.Context, *mcp.CallToolRequest, struct{}) (*mcp.CallToolResult, any, error) {
			return &mcp.CallToolResult{}, nil, nil
		})
	}
	write("main", "mcp-sources.json", []map[string]any{{"id": "personal-assistant", "url": mcpServer.URL, "exposure": "eager", "eager_tools": []string{"tool_39"}}})
	write("main", "mcp-tool-catalog.json", map[string]any{"personal-assistant": map[string]any{"tools": catalog}})
	refreshed, err := client.PrepareRun(ctx, lazyLookup)
	if err != nil || refreshed.Atoms[0].Value.Source["version"] != lazy.Atoms[0].Value.Source["version"] || strings.Contains(fmt.Sprint(refreshed.Atoms[0].Value.Content), "tool_39") {
		t.Fatalf("tool refresh changed source-only Context: %v", err)
	}
	definitions := checkCount(32)
	overflow, err := search(lazyLookup, "tool_38", 1, definitions.ToolNames)
	if err != nil || len(overflow) != 1 || overflow[0].Tool != "session:personal-assistant/tool_38" {
		t.Fatalf("eager overflow not searchable: %+v %v", overflow, err)
	}
	direct, err := search(lazyLookup, "tool_39", 32, definitions.ToolNames)
	if err != nil {
		t.Fatal(err)
	}
	for _, tool := range direct {
		if tool.Tool == "session:personal-assistant/tool_39" {
			t.Fatal("active eager tool reappeared in lazy search")
		}
	}

	prioritized := false
	for _, runtime := range definitions.ToolNames {
		if runtime == "mcp_personal-assistant:tool_39" {
			prioritized = true
		}
	}
	if !prioritized {
		t.Fatal("explicit eager priority lost to tool budget")
	}
	catalog = catalog[:4]
	for _, tool := range catalog {
		tool.Description = strings.Repeat("x", 24000)
	}
	write("main", "mcp-tool-catalog.json", map[string]any{"personal-assistant": map[string]any{"tools": catalog}})
	checkCount(2)
	write("main", "mcp-credentials.json", map[string]any{"personal-assistant": nil})
	entries, err = store.List(ctx, mainID)
	if err != nil || len(entries) != 1 || entries[0].Status != "已撤销" {
		t.Fatalf("revoked source exposes names: %+v %v", entries, err)
	}
	definitions, err = store.SessionTools(ctx, mainID)
	if err != nil || len(definitions.Tools) != 0 {
		t.Fatal("revoked tools remain exposed")
	}
}
