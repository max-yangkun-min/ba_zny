package server

import (
	"context"
	"encoding/json"
	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestBuiltinKnowledgeConfigDoesNotContactStore(t *testing.T) {
	h := &pluginConfigHandler{builtinPackages: sessionmcp.BuiltinPackages{"knowledge-library": {Root: "../../../builtin/plugins/knowledge-library"}}, python: "http://store.invalid"}
	root, err := h.packageFor(httptest.NewRequest(http.MethodPost, "/", nil), "knowledge-library")
	if err != nil {
		t.Fatal(err)
	}
	contract, err := pluginconfig.LoadContract(root)
	if err != nil || (contract != nil && len(contract.Fields) != 0) {
		t.Fatalf("built-in source unexpectedly needs configuration: %+v, %v", contract, err)
	}
}

func TestBuiltinKnowledgeBridgeDiscoversLocallyAndPreservesEvidence(t *testing.T) {
	calls := 0
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if r.URL.Path != "/internal/runner/knowledge-library" || r.Header.Get("Authorization") == "" {
			t.Error("missing internal boundary")
		}
		var body struct {
			UserID    string `json:"user_id"`
			SessionID string `json:"session_id"`
			Params    struct {
				Arguments map[string]any `json:"arguments"`
			} `json:"params"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
		}
		if body.UserID != "alice" || body.SessionID != "owned" || body.Params.Arguments["q"] != "policy" {
			t.Errorf("body=%+v", body)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"content":[{"type":"text","text":"found"}],"_meta":{"cn.com.bladeai.agent/evidence":[{"id":"1","title":"Policy","text":"source"}]}}`))
	}))
	defer upstream.Close()
	api, err := serverapi.New(upstream.URL, make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	client, err := builtinKnowledgeConnector(api, nil)(ctx, sessionmcp.Identity{UserID: "alice", SessionID: "owned"}, sessionmcp.Admission{Plugin: "knowledge-library", Transport: "builtin", PackageRoot: "../../../builtin/plugins/knowledge-library"})
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	tools, err := client.ListTools(ctx, nil)
	if err != nil || len(tools.Tools) < 4 || calls != 0 {
		t.Fatalf("tools=%+v calls=%d err=%v", tools, calls, err)
	}
	result, err := client.CallTool(ctx, &mcp.CallToolParams{Name: "search", Arguments: map[string]any{"q": "policy", "user_id": "bob"}})
	if err != nil || result.Meta[sessionmcp.Namespace+"evidence"] == nil || calls != 1 {
		t.Fatalf("result=%+v err=%v", result, err)
	}
}

type knowledgeAuthority struct{ admitted sessionmcp.Admission }

func (a knowledgeAuthority) List(context.Context, sessionmcp.Identity) ([]sessionmcp.Entry, error) {
	return nil, nil
}
func (a knowledgeAuthority) Admit(context.Context, sessionmcp.Identity, string, sessionmcp.Purpose) (sessionmcp.Admission, error) {
	return a.admitted, nil
}
func (a knowledgeAuthority) Expire(context.Context, sessionmcp.Identity, sessionmcp.Admission) error {
	return nil
}

func TestBuiltinKnowledgeSelectedContextPassesDispatcherSchema(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Params struct {
				Name      string `json:"name"`
				Arguments struct {
					IDs []string `json:"ids"`
				} `json:"arguments"`
			} `json:"params"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
		}
		if body.Params.Name != "read_selected" || len(body.Params.Arguments.IDs) != 1 || body.Params.Arguments.IDs[0] != "4" {
			t.Errorf("params=%+v", body.Params)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"content":[{"type":"text","text":"{\"text\":\"library context\"}"}]}`))
	}))
	defer upstream.Close()
	api, err := serverapi.New(upstream.URL, make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	admitted := sessionmcp.Admission{ID: "plugin:knowledge-library/library", Plugin: "knowledge-library", Server: "library", Transport: "builtin", Status: "可用", PackageRoot: "../../../builtin/plugins/knowledge-library", Context: &sessionmcp.EntityTool{Server: "library", Tool: "read_selected"}}
	dispatcher := sessionmcp.NewDispatcher(knowledgeAuthority{admitted}, builtinKnowledgeConnector(api, nil))
	defer dispatcher.Close()
	result, err := dispatcher.EntityContext(context.Background(), sessionmcp.Identity{UserID: "alice", SessionID: "owned"}, []sessionmcp.EntityRef{{Provider: "plugin", Plugin: "knowledge-library", Server: "library", ID: "4", Label: "资料"}})
	if err != nil || result["content"] != "plugin:knowledge-library/library\nlibrary context" {
		t.Fatalf("context=%+v err=%v", result, err)
	}
}
