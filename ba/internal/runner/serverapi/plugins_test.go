package serverapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestPluginCatalogUsesGoAndRootChildShareFixedTools(t *testing.T) {
	var capabilityQueries, sessionToolQueries atomic.Int32
	python := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/internal/runner/capabilities" {
			capabilityQueries.Add(1)
			w.Write([]byte(`{"status":"known","capabilities":[],"expires_at":"2099-01-01T00:00:00Z"}`))
			return
		}
		var lookup map[string]any
		json.NewDecoder(r.Body).Decode(&lookup)
		path := r.URL.Path
		if path == "/internal/runner/prepare" {
			section, _ := lookup["section"].(string)
			if section == "" {
				section = "all"
			}
			path += "/" + section
		}
		switch path {
		case "/internal/runner/prepare/all":
			w.Write([]byte(`{"spec":{"session_id":"s1","user_id":"alice","mode":"executing","tools":[],"tool_names":{}},"atoms":[],"capabilities":{"status":"known","capabilities":[],"expires_at":"2099-01-01T00:00:00Z"}}`))
		case "/internal/runner/prepare/context":
			w.Write([]byte(`{"spec":{"session_id":"s1","user_id":"alice","mode":"executing"},"atoms":[],"capabilities":{"status":"known","capabilities":["browser.use"],"expires_at":"2099-01-01T00:00:00Z"}}`))
		case "/internal/runner/child-spec":
			w.Write([]byte(`{"system_prompt":"child","context_loop_name":"agent:one","context_atoms":[],"tools":[],"tool_names":{}}`))
		default:
			t.Errorf("unexpected Python callback %s", r.URL.Path)
			http.Error(w, "unexpected", 500)
		}
	}))
	defer python.Close()
	status := "可用"
	toolsVersion := "first-definition"
	unavailable := false
	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/internal/runner/capabilities" {
			w.Write([]byte(`{"status":"known","capabilities":[],"expires_at":"2099-01-01T00:00:00Z"}`))
			return
		}
		if r.Header.Get("Authorization") != "Bearer "+strings.Repeat("00", 32) {
			t.Error("gateway authentication lost")
		}
		var input map[string]any
		json.NewDecoder(r.Body).Decode(&input)
		if input["session_id"] != "s1" || input["user_id"] != nil {
			t.Fatalf("client identity supplied: %v", input)
		}
		switch r.URL.Path {
		case "/api/internal/runner/plugins/connector-catalog":
			w.Write([]byte(`[]`))
		case "/api/internal/runner/plugins/session-tools":
			sessionToolQueries.Add(1)
			w.Write([]byte(`{"tools":[],"tool_names":{}}`))
		case "/api/internal/runner/plugins/catalog-context":
			if unavailable {
				http.Error(w, "gateway unavailable", http.StatusServiceUnavailable)
				return
			}
			json.NewEncoder(w).Encode([]map[string]any{{"id": "plugin:crm/customer", "description": "Find customers", "status": status, "tools_version": toolsVersion, "tools": []map[string]any{{"tool": "plugin:crm/customer/search", "description": "Find customers"}}}})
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
	prepared, err := client.PrepareRun(context.Background(), lookup)
	root := prepared.Spec
	if err != nil {
		t.Fatal(err)
	}
	contextLookup := lookup
	contextLookup.Section = "context"
	contextOnly, err := client.PrepareRun(context.Background(), contextLookup)
	if err != nil || len(contextOnly.Spec.Tools) != 0 || sessionToolQueries.Load() != 1 || capabilityQueries.Load() != 0 {
		t.Fatalf("context-only prepare rebuilt tools or refreshed preloaded capabilities: tools=%d calls=%d capabilities=%d err=%v",
			len(contextOnly.Spec.Tools), sessionToolQueries.Load(), capabilityQueries.Load(), err)
	}
	foundCapability := false
	for _, atom := range contextOnly.Atoms {
		if atom.Name == "platform_capabilities" && strings.Contains(atom.Value.Content.(string), "browser.use") {
			foundCapability = true
		}
	}
	if !foundCapability {
		t.Fatal("context-only prepare did not use returned capabilities")
	}
	child, err := client.GetChildSpec(context.Background(), lookup, "agent:one", "look up customer", "")
	if err != nil {
		t.Fatal(err)
	}
	if len(root.Tools) != 5 || len(child.Tools) != 3 {
		t.Fatal("fixed tools absent in a run path")
	}
	for _, flags := range []map[string]bool{root.ToolIntentOnly, child.ToolIntentOnly} {
		if !flags["lazy:search"] || !flags["lazy:run"] || !flags["code:run"] {
			t.Fatalf("root/child description transport missing: %v", flags)
		}
	}

	for _, names := range []map[string]string{root.ToolNames, child.ToolNames} {
		if names["lazy_tool_search"] != "lazy:search" || names["lazy_tool_inspect"] != "" || names["lazy_tool_list"] != "" || names["lazy_tool_run"] != "lazy:run" || names["platform_run"] != "" || names["plugin_run"] != "" {
			t.Fatal("platform entry missing")
		}
	}
	for _, atoms := range [][]Atom{prepared.Atoms, child.ContextAtoms} {
		found := false
		for _, atom := range atoms {
			if atom.Name == "lazy_tool_catalog" {
				found = atom.Value != nil && strings.Contains(atom.Value.Content.(string), "memory") && !strings.Contains(atom.Value.Content.(string), "inputSchema") && !strings.Contains(atom.Value.Content.(string), "plugin:crm/customer/search")
			}
		}
		if !found {
			t.Fatal("platform lazy name catalog missing or schemas leaked")
		}
	}
	var frozen struct {
		ToolNames      map[string]string `json:"tool_names"`
		ToolIntentOnly map[string]bool   `json:"tool_intent_only"`
	}
	if json.Unmarshal(root.Raw, &frozen) != nil || frozen.ToolNames["lazy_tool_run"] != "lazy:run" {
		t.Fatal("platform entry missing from frozen spec")
	}
	if !frozen.ToolIntentOnly["lazy:run"] {
		t.Fatal("resume would forward the display description into strict business arguments")
	}
	for _, tool := range append(root.Tools, child.Tools...) {
		if strings.Contains(string(tool), "crm") {
			t.Fatal("catalog leaked into fixed definitions")
		}
	}

	first, err := client.PrepareRun(context.Background(), lookup)
	if err != nil {
		t.Fatal(err)
	}
	same, err := client.PrepareRun(context.Background(), lookup)
	if err != nil {
		t.Fatal(err)
	}
	if first.Atoms[0].Value.Source["version"] != same.Atoms[0].Value.Source["version"] || first.Atoms[0].Value.Source["form"] != "diff" {
		t.Fatal("unchanged catalog invalidates Context")
	}
	toolsVersion = "description-and-parameters-updated"
	updated, err := client.PrepareRun(context.Background(), lookup)
	if err != nil {
		t.Fatal(err)
	}
	if first.Atoms[0].Value.Source["version"] == updated.Atoms[0].Value.Source["version"] || !strings.Contains(updated.Atoms[0].Value.Content.(string), "历史中的说明可能已过时") {
		t.Fatal("updated tool definitions did not invalidate the Context atom")
	}
	status = "已过期"
	changed, err := client.PrepareRun(context.Background(), lookup)
	if err != nil {
		t.Fatal(err)
	}
	if first.Atoms[0].Value.Source["version"] == changed.Atoms[0].Value.Source["version"] {
		t.Fatal("current login status not reflected")
	}
	result, err := client.RunPlugin(context.Background(), lookup, map[string]any{"source": "plugin:crm/customer", "tool": "search", "arguments": map[string]any{}})
	if err != nil || result.Output != "customer" {
		t.Fatalf("direct Go call failed: %+v %v", result, err)
	}
	unavailable = true
	if _, err := client.PrepareRun(context.Background(), lookup); err == nil {
		t.Fatal("root execution silently lost its lazy sources")
	}
	if _, err := client.GetChildSpec(context.Background(), lookup, "agent:one", "look up customer", ""); err == nil {
		t.Fatal("child execution silently lost its lazy sources")
	}
}

// 上游模型（如 deepseek）要求 function.parameters.required 必须是数组；
// nil 切片会被 json.Marshal 序列化成 null 并让整个请求 400。
func TestLazyDefinitionsAlwaysEmitRequiredArray(t *testing.T) {
	tools, names := lazyDefinitions("executing")
	if len(tools) == 0 {
		t.Fatal("executing mode must expose lazy tools")
	}
	if len(names) != 3 || names["code_mode_run"] != "code:run" || names["lazy_tool_search"] != "lazy:search" || names["lazy_tool_run"] != "lazy:run" {
		t.Fatalf("unexpected lazy entries: %v", names)
	}
	for _, raw := range tools {
		var decoded struct {
			Function struct {
				Name       string `json:"name"`
				Parameters struct {
					Properties map[string]any   `json:"properties"`
					Required   *json.RawMessage `json:"required"`
				} `json:"parameters"`
			} `json:"function"`
		}
		if err := json.Unmarshal(raw, &decoded); err != nil {
			t.Fatalf("decode %s: %v", raw, err)
		}
		if decoded.Function.Parameters.Required == nil {
			t.Fatalf("%s: required is missing", decoded.Function.Name)
		}
		if string(*decoded.Function.Parameters.Required) == "null" {
			t.Fatalf("%s: required must not be null", decoded.Function.Name)
		}
		if !strings.HasPrefix(string(*decoded.Function.Parameters.Required), "[") {
			t.Fatalf("%s: required is not an array: %s", decoded.Function.Name, *decoded.Function.Parameters.Required)
		}
	}
}

func TestDynamicToolDefinitionsRespectSessionDisabledNames(t *testing.T) {
	tools, names := lazyDefinitions("executing")
	filterDisabledTools([]string{"lazy:run", "lazy:search", "code:run"}, &tools, names)
	if len(tools) != 0 || len(names) != 0 {
		t.Fatalf("disabled lazy definitions survived: %s %+v", tools, names)
	}
}

func TestDisabledScheduleIsAbsentFromCatalogAndSearch(t *testing.T) {
	for _, schemas := range []bool{false, true} {
		sources := platformSources(schemas)
		enabled := false
		for _, source := range sources {
			if source.ID == "platform:schedule" {
				enabled = true
			}
		}
		if !enabled {
			t.Fatal("BA default catalog lost schedules")
		}
		filtered := FilterPlatformSources(sources, []string{"platform:schedule"})
		for _, source := range filtered {
			if source.ID == "platform:schedule" {
				t.Fatal("disabled schedule advertised")
			}
		}
		if len(filtered) != len(sources)-1 {
			t.Fatal("unrelated platform domains changed")
		}
	}
}

func TestMediaRecoveryRemainsDiscoverableWithoutNewGenerationAccess(t *testing.T) {
	for _, state := range []string{"known", "unknown"} {
		sources := capabilityPlatformSources(platformSources(true), CapabilitySnapshot{Status: state})
		names := map[string]bool{}
		for _, source := range sources {
			for _, tool := range source.Tools {
				names[tool.Tool] = true
			}
		}
		if !names["platform:media/image_query"] || !names["platform:media/video_query"] || names["platform:media/image_generate"] || names["platform:media/video_submit"] {
			t.Fatalf("recovery or generation policy lost: %v", names)
		}
	}
}
