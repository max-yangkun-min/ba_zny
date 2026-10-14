package tools

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/lazytools"
	"github.com/blade-hq/blade-agent/ba/internal/host/platformtools"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestLazyInspectSelectsOnePlatformSchema(t *testing.T) {
	d := &Dispatcher{spec: serverapi.RunSpec{Mode: "executing", RuntimeType: "sandbox"}}
	result := d.Call(context.Background(), "root", "lazy:inspect", "inspect", map[string]any{"tool": "platform:history/search"})
	var tool lazytools.Tool
	if result.IsError || json.Unmarshal([]byte(result.Output), &tool) != nil {
		t.Fatalf("%+v", result)
	}
	domain, _ := platformtools.Inspect("history")
	expected, _ := json.Marshal(domain.Tools[1].InputSchema)
	actual, _ := json.Marshal(tool.InputSchema)
	if tool.Tool != "platform:history/search" || string(actual) != string(expected) {
		t.Fatalf("schema lost: %s", result.Output)
	}
	for _, args := range []map[string]any{{"tool": "platform:history/unknown"}, {"tool": "platform:history/search", "domain": "history"}} {
		if !d.Call(context.Background(), "root", "lazy:inspect", "invalid", args).IsError {
			t.Fatal("invalid inspect accepted")
		}
	}
	if !d.Call(context.Background(), "root", "lazy:run", "files", map[string]any{"tool": "platform:history/search", "arguments": map[string]any{"query": "a"}, "files": map[string]any{}}).IsError {
		t.Fatal("platform files accepted")
	}
}

func TestLazyPluginAndSessionRoutingPreservesResults(t *testing.T) {
	for _, source := range []string{"plugin:crm/customer", "session:crm"} {
		t.Run(source, func(t *testing.T) {
			count := 0
			files := map[string]any{"read": []any{"in.txt"}, "write": "out.txt"}
			gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				count++
				var args map[string]any
				if json.NewDecoder(r.Body).Decode(&args) != nil || args["source"] != source || args["session_id"] != "s1" {
					t.Errorf("identity or source changed: %v", args)
				}
				switch r.URL.Path {
				case "/api/internal/runner/plugins/inspect":
					w.Write([]byte(`[{"name":"search/one%","description":"search","inputSchema":{"type":"object","properties":{"q":{"type":"string"}},"required":["q"]}},{"name":"other","inputSchema":{"type":"object"}}]`))
				case "/api/internal/runner/plugins/run":
					if args["tool"] != "search/one%" || !reflect.DeepEqual(args["files"], files) {
						t.Errorf("call fields lost: %v", args)
					}
					w.Write([]byte(`{"output":"[1] done","is_error":true,"extra_content":[{"type":"text","text":"attachment"}],"metadata":{"ui":{"target":"inline"},"workspace_changed":true},"presentation":{"server_id":"crm","tool_name":"search/one%","display_name":"Search"},"evidence":[{"label":1,"title":"record"}]}`))
				default:
					t.Errorf("unexpected operation: %s", r.URL.Path)
				}
			}))
			defer gateway.Close()
			api, _ := serverapi.New(gateway.URL, make([]byte, 32))
			api.EnablePluginGateway(gateway.URL)
			d := &Dispatcher{api: api, lookup: serverapi.Lookup{SessionID: "s1", UserID: "alice"}, spec: serverapi.RunSpec{Mode: "executing", RuntimeType: "sandbox"}}
			id := lazytools.ID(source, "search/one%")
			inspected := d.Call(context.Background(), "root", "lazy:inspect", "inspect", map[string]any{"tool": id})
			if inspected.IsError || strings.Contains(inspected.Output, "other") || !strings.Contains(inspected.Output, "required") {
				t.Fatalf("bad single inspect: %+v", inspected)
			}
			result := d.Call(context.Background(), "root", "lazy:run", "run", map[string]any{"tool": id, "arguments": map[string]any{"q": "a"}, "files": files})
			if count != 2 || result.Output != "[1] done" || !result.IsError || result.Metadata["workspace_changed"] != true || len(result.ExtraContent) != 1 || result.PluginPresentation == nil || result.Evidence == nil {
				t.Fatalf("result or retry semantics lost: %+v count=%d", result, count)
			}
			missing := d.Call(context.Background(), "root", "lazy:inspect", "missing", map[string]any{"tool": lazytools.ID(source, "missing")})
			if !missing.IsError {
				t.Fatal("unknown tool schema fabricated")
			}
		})
	}
}
