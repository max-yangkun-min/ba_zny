package serverapi_test

import (
	"context"
	"encoding/json"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	contextprojection "github.com/blade-hq/blade-agent/ba/internal/runner/context"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestConnectorRuleAskToAllowUpdatesSnapshotAndSurvivesReload(t *testing.T) {
	var allowed atomic.Bool
	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/internal/runner/capabilities":
			w.Write([]byte(`{"status":"known","capabilities":[],"expires_at":"2099-01-01T00:00:00Z"}`))
		case "/internal/runner/prepare":
			w.Write([]byte(`{"spec":{"session_id":"s1","user_id":"alice","mode":"executing"},"atoms":[]}`))
		case "/api/internal/runner/plugins/session-tools":
			w.Write([]byte(`{"tools":[],"tool_names":{}}`))
		case "/api/internal/runner/plugins/catalog-context":
			w.Write([]byte(`[]`))
		case "/api/internal/runner/plugins/connector-catalog":
			value := "off"
			if allowed.Load() {
				value = "allow"
			}
			json.NewEncoder(w).Encode([]any{map[string]any{"id": "plugin:connector.builtin.feishu/feishu", "display_name": "飞书", "rules": []any{map[string]string{"id": "feishu:im:send", "label": "发送消息", "value": value}}}})
		default:
			t.Errorf("unexpected path %s", r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer gateway.Close()
	api, _ := serverapi.New(gateway.URL, make([]byte, 32))
	api.EnablePluginGateway(gateway.URL)
	load := func() []serverapi.Atom {
		t.Helper()
		p, e := api.PrepareRun(context.Background(), serverapi.Lookup{SessionID: "s1", UserID: "alice", EffectiveMode: "executing"})
		if e != nil {
			t.Fatal(e)
		}
		for _, a := range p.Atoms {
			if a.Name == "connector-catalog" {
				return []serverapi.Atom{a}
			}
		}
		t.Fatal("missing connector atom")
		return nil
	}
	first, e := contextprojection.Project(load(), sessions.History{})
	if e != nil || len(first) != 1 || !strings.Contains(string(first[0].Message), `value=\"off\"`) {
		t.Fatalf("missing current off: %+v %v", first, e)
	}
	history := sessions.HistoryFromEntries(first)
	if same, e := contextprojection.Project(load(), history); e != nil || len(same) != 0 {
		t.Fatal("unchanged settings repeated", same, e)
	}
	allowed.Store(true)
	atoms := load()
	if atoms[0].UpdateFormat != "snapshot" || !strings.Contains(atoms[0].Value.Content.(string), `value="allow"`) || strings.Contains(atoms[0].Value.Content.(string), `value="off"`) {
		t.Fatalf("stale rule baseline: %+v", atoms[0])
	}
	updates, e := contextprojection.Project(atoms, history)
	if e != nil || len(updates) != 1 {
		t.Fatal(updates, e)
	}
	var data struct {
		UpdateFormat string `json:"update_format"`
		FullContent  string `json:"full_content"`
	}
	json.Unmarshal(updates[0].Extra["data"], &data)
	if data.UpdateFormat != "snapshot" || !strings.Contains(data.FullContent, `value="allow"`) || strings.Contains(data.FullContent, `value="off"`) {
		t.Fatalf("allow did not supersede off: %+v", data)
	}
	updates[0].ParentID = first[0].ID
	encoded, _ := json.Marshal(append(first, updates...))
	var restored []sessions.Entry
	json.Unmarshal(encoded, &restored)
	if again, e := contextprojection.Project(load(), sessions.HistoryFromEntries(restored)); e != nil || len(again) != 0 {
		t.Fatal("reload repeated rule snapshot", again, e)
	}
}
