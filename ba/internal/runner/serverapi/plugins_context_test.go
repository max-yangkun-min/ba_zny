package serverapi_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/lazytools"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	contextprojection "github.com/blade-hq/blade-agent/ba/internal/runner/context"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestCatalogContextUpdateSurvivesHistoryReload(t *testing.T) {
	var changed atomic.Bool
	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/internal/runner/capabilities" {
			w.Write([]byte(`{"status":"known","capabilities":[],"expires_at":"2099-01-01T00:00:00Z"}`))
			return
		}
		switch r.URL.Path {
		case "/internal/runner/prepare":
			_, _ = w.Write([]byte(`{"spec":{"session_id":"s1","user_id":"alice","mode":"executing","tools":[],"tool_names":{}},"atoms":[]}`))
		case "/api/internal/runner/plugins/session-tools":
			_, _ = w.Write([]byte(`{"tools":[],"tool_names":{}}`))
		case "/api/internal/runner/plugins/connector-catalog":
			_, _ = w.Write([]byte(`[]`))
		case "/api/internal/runner/plugins/catalog-context":
			tool := lazytools.Tool{Tool: "messages_search", Description: "Search messages", InputSchema: map[string]any{"type": "object"}}
			if changed.Load() {
				tool.Description = "Use from_ids; do not use names as query"
			}
			_ = json.NewEncoder(w).Encode([]lazytools.Source{{ID: "session:sw", Status: "可用", ToolsVersion: lazytools.DefinitionVersion([]lazytools.Tool{tool})}})
		default:
			t.Errorf("unexpected request %s", r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer gateway.Close()
	api, _ := serverapi.New(gateway.URL, make([]byte, 32))
	api.EnablePluginGateway(gateway.URL)
	load := func() []serverapi.Atom {
		prepared, err := api.PrepareRun(context.Background(), serverapi.Lookup{SessionID: "s1", UserID: "alice", EffectiveMode: "executing"})
		if err != nil {
			t.Fatal(err)
		}
		for _, atom := range prepared.Atoms {
			if atom.Name == "lazy_tool_catalog" {
				return []serverapi.Atom{atom}
			}
		}
		t.Fatal("missing catalog atom")
		return nil
	}
	history := sessions.History{}
	first, err := contextprojection.Project(load(), history)
	if err != nil || len(first) != 1 {
		t.Fatalf("initial projection: %v %v", first, err)
	}
	history = sessions.HistoryFromEntries(first)
	if same, err := contextprojection.Project(load(), history); err != nil || len(same) != 0 {
		t.Fatalf("unchanged catalog repeated: %v %v", same, err)
	}
	changed.Store(true)
	updates, err := contextprojection.Project(load(), history)
	if err != nil || len(updates) != 1 {
		t.Fatalf("updated projection: %v %v", updates, err)
	}
	var data struct {
		UpdateFormat string `json:"update_format"`
		Reason       string `json:"reason"`
	}
	_ = json.Unmarshal(updates[0].Extra["data"], &data)
	if data.Reason != "changed" || strings.Contains(string(updates[0].Message), "工具说明版本") || strings.Contains(string(updates[0].Message), "尚未确认") {
		t.Fatalf("definition update leaked internal version or missed refresh: data=%+v msg=%s", data, updates[0].Message)
	}
	updates[0].ParentID = first[0].ID
	encoded, _ := json.Marshal(append(first, updates...))
	var reloaded []sessions.Entry
	if err := json.Unmarshal(encoded, &reloaded); err != nil {
		t.Fatal(err)
	}
	if repeated, err := contextprojection.Project(load(), sessions.HistoryFromEntries(reloaded)); err != nil || len(repeated) != 0 {
		t.Fatalf("reloaded history lost the catalog baseline: %v %v", repeated, err)
	}
}

func TestDisabledLazyAndBashToolsEmitAbsentAtoms(t *testing.T) {
	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/internal/runner/prepare":
			_, _ = w.Write([]byte(`{"spec":{"session_id":"s1","user_id":"alice","mode":"executing","disable_tools":["bash:Bash","lazy:search","lazy:run","code:run"],"tools":[],"tool_names":{}},"atoms":[]}`))
		case "/api/internal/runner/plugins/session-tools":
			_, _ = w.Write([]byte(`{"tools":[],"tool_names":{}}`))
		default:
			t.Errorf("disabled atoms should not query %s", r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer gateway.Close()
	api, _ := serverapi.New(gateway.URL, make([]byte, 32))
	api.EnablePluginGateway(gateway.URL)
	prepared, err := api.PrepareRun(context.Background(), serverapi.Lookup{SessionID: "s1", UserID: "alice", EffectiveMode: "executing"})
	if err != nil {
		t.Fatal(err)
	}
	statuses := map[string]string{}
	for _, atom := range prepared.Atoms {
		statuses[atom.Name] = atom.Status
	}
	for _, name := range []string{"lazy_tool_catalog", "platform_capabilities", "connector-catalog"} {
		if statuses[name] != "absent" {
			t.Fatalf("expected %s status=absent when gated off, got %q (all=%v)", name, statuses[name], statuses)
		}
	}
}
