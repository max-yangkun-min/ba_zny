package serverapi

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/plan"
)

func TestPreparePrefixReusePreservesCurrentInputAndObservesMCPRevocation(t *testing.T) {
	workspace := t.TempDir()
	meta := filepath.Join(workspace, ".resource-meta", "s1")
	if err := os.MkdirAll(meta, 0700); err != nil {
		t.Fatal(err)
	}
	var definitions, matches atomic.Int32
	python := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		var lookup struct {
			CachedPrefixKey string `json:"cached_prefix_key"`
			Input           struct {
				Message string `json:"message"`
			} `json:"input"`
		}
		if req.URL.Path != "/internal/runner/prepare" || json.NewDecoder(req.Body).Decode(&lookup) != nil {
			t.Error("unexpected callback", req.URL.Path)
			w.WriteHeader(500)
			return
		}
		spec := map[string]any{"mode": "executing", "session_id": "s1", "user_id": "alice", "message": lookup.Input.Message}
		reused := lookup.CachedPrefixKey == "prefix"
		if reused {
			matches.Add(1)
		} else {
			spec["system_prompt"] = "stable system"
			spec["tools"], spec["tool_names"] = []any{}, map[string]string{}
		}
		json.NewEncoder(w).Encode(map[string]any{"spec": spec, "prefix_key": "prefix", "prefix_reused": reused,
			"capabilities": CapabilitySnapshot{Status: "known"}})
	}))
	defer python.Close()
	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		switch req.URL.Path {
		case "/api/internal/runner/plugins/catalog-context", "/api/internal/runner/plugins/connector-catalog":
			w.Write([]byte(`[]`))
		case "/api/internal/runner/plugins/session-tools":
			definitions.Add(1)
			if _, err := os.Stat(filepath.Join(meta, "mcp-credentials.json")); os.IsNotExist(err) {
				w.Write([]byte(`{"tools":[{"type":"function","function":{"name":"mcp_test","parameters":{"type":"object"}}}],"tool_names":{"mcp_test":"mcp_test:read"}}`))
			} else {
				w.Write([]byte(`{"tools":[],"tool_names":{}}`))
			}
		default:
			t.Error("unexpected gateway operation", req.URL.Path)
			w.WriteHeader(500)
		}
	}))
	defer gateway.Close()
	client, err := New(python.URL, make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	client.EnablePluginGateway(gateway.URL)
	lookup := Lookup{SessionID: "s1", UserID: "alice", PrefixWorkspace: workspace,
		PrefixConfig: &sessions.ConfigurationStamp{Revision: 1}, Input: json.RawMessage(`{"message":"first"}`)}
	first, err := client.PrepareRun(t.Context(), lookup)
	if err != nil {
		t.Fatal(err)
	}
	lookup.Input = json.RawMessage(`{"message":"second"}`)
	second, err := client.PrepareRun(t.Context(), lookup)
	if err != nil {
		t.Fatal(err)
	}
	firstTools, _ := json.Marshal(first.Spec.ModelTools)
	secondTools, _ := json.Marshal(second.Spec.ModelTools)
	var frozen RunSpec
	if err := json.Unmarshal(second.Spec.Raw, &frozen); err != nil {
		t.Fatal(err)
	}
	if definitions.Load() != 1 || matches.Load() != 1 || !bytes.Equal(firstTools, secondTools) ||
		string(second.Spec.Message) != `"second"` || frozen.SystemPrompt != "stable system" ||
		frozen.ToolNames["plan_mark"] != plan.MarkTool || second.Spec.ModelToolTokens != first.Spec.ModelToolTokens {
		t.Fatalf("prepared prefix or fresh input was lost: %+v", second.Spec)
	}
	if err := os.WriteFile(filepath.Join(meta, "mcp-credentials.json"), []byte(`{"test":null}`), 0600); err != nil {
		t.Fatal(err)
	}
	third, err := client.PrepareRun(context.Background(), lookup)
	if err != nil || definitions.Load() != 2 || matches.Load() != 1 || third.Spec.ToolNames["mcp_test"] != "" {
		t.Fatalf("revocation reused old tools: names=%v definitions=%d hits=%d err=%v", third.Spec.ToolNames, definitions.Load(), matches.Load(), err)
	}
}
