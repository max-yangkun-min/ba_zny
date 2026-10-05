package serverapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestPluginCatalogUsesGoAndRootChildShareFixedTools(t *testing.T) {
	python := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/internal/runner/run-spec":
			w.Write([]byte(`{"session_id":"s1","user_id":"alice","mode":"executing","tools":[],"tool_names":{}}`))
		case "/internal/runner/child-spec":
			w.Write([]byte(`{"system_prompt":"child","context_loop_name":"agent:one","context_atoms":[],"tools":[],"tool_names":{}}`))
		case "/internal/runner/context-atoms":
			w.Write([]byte(`{"atoms":[]}`))
		default:
			t.Errorf("unexpected Python callback %s", r.URL.Path)
			http.Error(w, "unexpected", 500)
		}
	}))
	defer python.Close()
	status := "可用"
	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+strings.Repeat("00", 32) {
			t.Error("gateway authentication lost")
		}
		var input map[string]any
		json.NewDecoder(r.Body).Decode(&input)
		if input["session_id"] != "s1" || input["user_id"] != nil {
			t.Fatalf("client identity supplied: %v", input)
		}
		switch r.URL.Path {
		case "/api/internal/runner/plugins/list":
			json.NewEncoder(w).Encode([]map[string]any{{"id": "plugin:crm/customer", "description": "Find customers", "status": status}})
		case "/api/internal/runner/plugins/run":
			w.Write([]byte(`{"output":"customer","is_error":false}`))
		default:
			t.Fatalf("unexpected Go operation: %s", r.URL.Path)
		}
	}))
	defer gateway.Close()
	client, _ := New(python.URL, make([]byte, 32))
	client.EnablePluginGateway(gateway.URL)
	lookup := Lookup{SessionID: "s1", UserID: "alice", EffectiveMode: "executing"}
	root, err := client.GetRunSpec(context.Background(), lookup)
	if err != nil {
		t.Fatal(err)
	}
	child, err := client.GetChildSpec(context.Background(), lookup, "agent:one", "look up customer", "")
	if err != nil {
		t.Fatal(err)
	}
	if len(root.Tools) != 3 || len(child.Tools) != 3 {
		t.Fatal("fixed tools absent in a run path")
	}
	for _, tool := range append(root.Tools, child.Tools...) {
		if strings.Contains(string(tool), "crm") {
			t.Fatal("catalog leaked into fixed definitions")
		}
	}
	first, err := client.LoadContextAtoms(context.Background(), lookup)
	if err != nil {
		t.Fatal(err)
	}
	same, err := client.LoadContextAtoms(context.Background(), lookup)
	if err != nil {
		t.Fatal(err)
	}
	if first[0].Value.Source["version"] != same[0].Value.Source["version"] || first[0].Value.Source["form"] != "diff" {
		t.Fatal("unchanged catalog invalidates Context")
	}
	status = "已过期"
	changed, err := client.LoadContextAtoms(context.Background(), lookup)
	if err != nil {
		t.Fatal(err)
	}
	if first[0].Value.Source["version"] == changed[0].Value.Source["version"] {
		t.Fatal("current login status not reflected")
	}
	result, err := client.CallPlugin(context.Background(), lookup, "run", map[string]any{"source": "plugin:crm/customer", "tool": "search", "arguments": map[string]any{}})
	if err != nil || result.Output != "customer" {
		t.Fatalf("direct Go call failed: %+v %v", result, err)
	}
}
