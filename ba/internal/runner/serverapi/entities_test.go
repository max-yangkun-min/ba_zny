package serverapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestEntitySnapshotKeepsFailureAndEmptyDistinct(t *testing.T) {
	for _, test := range []struct{ input, status string }{
		{`{"plugin_context":{"refs":[],"content":""}}`, "absent"},
		{`{"plugin_context":{"refs":[{"id":"b"}],"content":"B读取失败","version":"new"}}`, "present"},
		{`{"plugin_context":{"refs":[{"id":"a"}],"content":"冻结原文","version":"v1"}}`, "present"},
	} {
		atom := entityAtom(json.RawMessage(test.input))
		if atom.Status != test.status {
			t.Fatalf("atom=%+v", atom)
		}
		if atom.Status == "present" && atom.Value.Source["form"] != "diff" {
			t.Fatal("missing diff identity")
		}
	}
}

func TestSkillReferencesNeverReachPluginResolver(t *testing.T) {
	calls := 0
	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		var payload struct {
			Refs []map[string]any `json:"refs"`
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Fatal(err)
		}
		if len(payload.Refs) != 1 || payload.Refs[0]["provider"] != "plugin" {
			t.Errorf("unexpected refs: %+v", payload.Refs)
		}
		w.Write([]byte(`{"refs":[],"content":"plugin context"}`))
	}))
	defer gateway.Close()
	client, _ := New(gateway.URL, make([]byte, 32))
	client.EnablePluginGateway(gateway.URL)
	lookup := Lookup{SessionID: "s1"}
	client.resolveEntities(context.Background(), lookup, json.RawMessage(`[{"provider":"skill","id":"develop-skill","label":"开发技能"}]`))
	if calls != 0 {
		t.Fatal("skill-only message started plugin resolution")
	}
	client.resolveEntities(context.Background(), lookup, json.RawMessage(`[{"provider":"skill","id":"develop-skill","label":"开发技能"},{"provider":"plugin","plugin":"library","server":"main","id":"one","label":"制度"}]`))
	if calls != 1 {
		t.Fatal("mixed references did not resolve plugin")
	}
}
