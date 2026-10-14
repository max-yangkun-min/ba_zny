package tools

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/lazytools"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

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
			result := d.Call(context.Background(), "root", "lazy:run", "run", map[string]any{"tool": id, "arguments": map[string]any{"q": "a"}, "files": files})
			if count != 1 || result.Output != "[1] done" || !result.IsError || result.Metadata["workspace_changed"] != true || len(result.ExtraContent) != 1 || result.PluginPresentation == nil || result.Evidence == nil {
				t.Fatalf("result or retry semantics lost: %+v count=%d", result, count)
			}
		})
	}
}

func TestLazySearchReturnsGlobalMatchesAndPropagatesDiscoveryFailure(t *testing.T) {
	var failed atomic.Bool
	var requests atomic.Int32
	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.URL.Path != "/api/internal/runner/plugins/search-catalog" {
			t.Errorf("unexpected operation: %s", r.URL.Path)
		}
		if failed.Load() {
			http.Error(w, "CRM discovery failed", 502)
			return
		}
		w.Write([]byte(`[{"id":"plugin:crm/server","description":"Customer records","status":"可用","tools":[{"tool":"plugin:crm/server/lookup","description":"Search customer records","inputSchema":{"type":"object","properties":{"customer_id":{"type":"string"}},"required":["customer_id"]}}]},{"id":"session:finance","description":"Invoices","status":"可用","tools":[{"tool":"session:finance/lookup","description":"Find invoices for customer records","inputSchema":{"type":"object","properties":{"invoice_id":{"type":"string"}},"required":["invoice_id"]}}]}]`))
	}))
	defer gateway.Close()
	api, _ := serverapi.New(gateway.URL, make([]byte, 32))
	api.EnablePluginGateway(gateway.URL)
	d := &Dispatcher{api: api, lookup: serverapi.Lookup{SessionID: "s1", UserID: "alice"}, spec: serverapi.RunSpec{Mode: "executing", RuntimeType: "sandbox"}}
	result := d.Call(context.Background(), "root", "lazy:search", "search", map[string]any{"query": "customer records"})
	var output struct {
		Tools []lazytools.Tool `json:"tools"`
	}
	if result.IsError || json.Unmarshal([]byte(result.Output), &output) != nil || len(output.Tools) != 2 {
		t.Fatalf("global search lost matches: %+v", result)
	}
	for _, tool := range output.Tools {
		if tool.InputSchema == nil {
			t.Fatal("search lost schema")
		}
	}
	d = &Dispatcher{api: api, lookup: d.lookup, spec: serverapi.RunSpec{Mode: "executing", RuntimeType: "sandbox", ToolNames: map[string]string{"mcp_finance__lookup": "mcp_finance:lookup"}}}
	result = d.Call(context.Background(), "root", "lazy:search", "exclude-eager", map[string]any{"query": "customer records"})
	if result.IsError || json.Unmarshal([]byte(result.Output), &output) != nil || len(output.Tools) != 1 || output.Tools[0].Tool != "plugin:crm/server/lookup" {
		t.Fatalf("active eager tool remained searchable: %+v", result)
	}

	result = d.Call(context.Background(), "root", "lazy:search", "platform", map[string]any{"query": "platform history", "limit": float64(1)})
	if result.IsError || !strings.Contains(result.Output, "platform:history/") {
		t.Fatalf("platform search missing: %+v", result)
	}
	if requests.Load() != 2 {
		t.Fatal("same execution rediscovered its catalog")
	}
	for _, input := range []map[string]any{{"query": " "}, {"query": "customer", "limit": 1.5}, {"query": "customer", "source": "crm"}} {
		if !d.Call(context.Background(), "root", "lazy:search", "invalid", input).IsError {
			t.Fatalf("invalid search accepted: %v", input)
		}
	}
	failed.Store(true)
	d = &Dispatcher{api: api, lookup: d.lookup, spec: serverapi.RunSpec{Mode: "executing", RuntimeType: "sandbox"}}
	result = d.Call(context.Background(), "root", "lazy:search", "failed", map[string]any{"query": "platform history"})
	if !result.IsError || strings.Contains(result.Output, "inputSchema") {
		t.Fatalf("failed discovery returned partial success: %+v", result)
	}
	failed.Store(false)
	result = d.Call(context.Background(), "root", "lazy:search", "retry", map[string]any{"query": "platform:history/search"})
	if result.IsError || !strings.Contains(result.Output, "platform:history/search") {
		t.Fatalf("failure was cached: %+v", result)
	}
	result = d.Call(context.Background(), "root", "lazy:search", "reuse", map[string]any{"query": "customer records"})
	if result.IsError || requests.Load() != 4 {
		t.Fatal("successful catalog was not reused")
	}
	next := &Dispatcher{api: api, lookup: d.lookup, spec: d.spec}
	result = next.Call(context.Background(), "root", "lazy:search", "next-run", map[string]any{"query": "customer records"})
	if result.IsError || requests.Load() != 5 {
		t.Fatal("new execution reused the prior catalog")
	}

}
