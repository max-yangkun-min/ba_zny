package serverapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestConnectorContextUsesGoForRootAndChild(t *testing.T) {
	entries := `[{"id":"z","display_name":"ERP \"Z\"'","description":"采购 & <订单>","guide_description":"业务说明书","rules":[{"id":"send","label":"发送 & <消息>","value":"allow"}],"credentials":{"password":"secret"},"public_binding":{"connection_id":"sw-one","app_id":"app-one","account_label":"Robot \"One\"' & <bot>","pat":"secret-pat","app_secret":"secret-app"}},{"id":"a","description":"查询"}]`
	failed := false
	calls := 0
	python := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/internal/runner/capabilities" {
			w.Write([]byte(`{"status":"known","capabilities":[],"expires_at":"2099-01-01T00:00:00Z"}`))
			return
		}
		switch r.URL.Path {
		case "/internal/runner/prepare":
			w.Write([]byte(`{"spec":{"session_id":"s1","user_id":"u","mode":"executing"},"atoms":[]}`))
		case "/internal/runner/child-spec":
			w.Write([]byte(`{"context_atoms":[]}`))
		default:
			t.Errorf("unexpected Python call %s", r.URL.Path)
			http.Error(w, "unexpected", 500)
		}
	}))
	defer python.Close()
	goServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/internal/runner/capabilities" {
			w.Write([]byte(`{"status":"known","capabilities":[],"expires_at":"2099-01-01T00:00:00Z"}`))
			return
		}
		switch r.URL.Path {
		case "/api/internal/runner/plugins/connector-catalog":
			calls++
			if failed {
				http.Error(w, "unavailable", 503)
				return
			}
			w.Write([]byte(entries))
		case "/api/internal/runner/plugins/session-tools":
			w.Write([]byte(`{"tools":[],"tool_names":{}}`))
		case "/api/internal/runner/plugins/catalog-context":
			w.Write([]byte(`[]`))
		default:
			t.Errorf("unexpected Go call %s", r.URL.Path)
			http.Error(w, "unexpected", 500)
		}
	}))
	defer goServer.Close()
	c, _ := New(python.URL, make([]byte, 32))
	c.EnablePluginGateway(goServer.URL)
	lookup := Lookup{SessionID: "s1", UserID: "u"}
	root, err := c.PrepareRun(context.Background(), lookup)
	if err != nil {
		t.Fatal(err)
	}
	child, err := c.GetChildSpec(context.Background(), lookup, "agent:one", "task", "")
	if err != nil {
		t.Fatal(err)
	}
	for _, atoms := range [][]Atom{root.Atoms, child.ContextAtoms} {
		count := 0
		for _, atom := range atoms {
			if atom.Name != "connector-catalog" {
				continue
			}
			count++
			content := atom.Value.Content.(string)
			if atom.Order != 532 || atom.Status != "present" || strings.Contains(content, "secret") || !strings.Contains(content, `name="ERP &quot;Z&quot;&#x27;"`) || !strings.Contains(content, "采购 &amp; &lt;订单&gt;") || strings.Index(content, `source="a"`) > strings.Index(content, `source="z"`) {
				t.Fatalf("invalid connector context: %+v %s", atom, content)
			}
			if !strings.Contains(content, `value="allow"`) || !strings.Contains(content, "发送 &amp; &lt;消息&gt;：启用") {
				t.Fatalf("root/child lost current rule settings or escaping: %s", content)
			}
			if !strings.Contains(content, "业务说明书") || !strings.Contains(content, "z/connector_read_guide") {
				t.Fatalf("missing guide read entry: %s", content)
			}
			if !strings.Contains(content, `<binding connection_id="sw-one" app_id="app-one" account_label="Robot &quot;One&quot;&#x27; &amp; &lt;bot&gt;"/>`) {
				t.Fatalf("missing escaped public identity: %s", content)
			}
			raw, _ := json.Marshal(atom.Value.Source)
			if string(raw) != `{"data":{"replace_previous":true},"form":"catalog","key":"connected-connectors","kind":"connector-catalog","version":1}` {
				t.Fatalf("source changed: %s", raw)
			}
		}
		if count != 1 {
			t.Fatalf("connector atoms=%d", count)
		}
	}
	if calls != 2 {
		t.Fatalf("Go queries=%d", calls)
	}
	for _, binding := range []string{
		`{"connection_id":"sw-one","app_id":"app-two"}`,
		`{"connection_id":"sw-two","app_id":"app-two"}`,
		`{"connection_id":"sw-two"}`,
	} {
		entries = `[{"id":"z","public_binding":` + binding + `}]`
		atom, err := c.connectorAtom(context.Background(), lookup)
		if err != nil {
			t.Fatal(err)
		}
		content := atom.Value.Content.(string)
		if strings.Contains(content, `app_id="app-one"`) || !strings.Contains(content, "<binding ") {
			t.Fatalf("stale identity: %s", content)
		}
		if strings.Contains(binding, "app-two") {
			if !strings.Contains(content, `app_id="app-two"`) {
				t.Fatalf("replacement app identity missing: %s", content)
			}
		} else if strings.Contains(content, "app_id=") || !strings.Contains(content, "应用身份尚未刷新") {
			t.Fatalf("unknown application identity hidden: %s", content)
		}
		if strings.Contains(binding, "sw-two") && !strings.Contains(content, `connection_id="sw-two"`) {
			t.Fatalf("replacement connection identity missing: %s", content)
		}
	}
	entries = `[]`
	if atom, err := c.connectorAtom(context.Background(), lookup); err != nil || atom.Status != "absent" {
		t.Fatalf("empty: %+v", atom)
	}
	entries = `[{"id":"new","description":"新连接"}]`
	if atom, err := c.connectorAtom(context.Background(), lookup); err != nil || atom.Status != "present" || !strings.Contains(atom.Value.Content.(string), "新连接") {
		t.Fatalf("refresh: %+v", atom)
	}
	failed = true
	if atom, err := c.connectorAtom(context.Background(), lookup); err != nil || atom.Status != "present" || strings.Contains(atom.Value.Content.(string), "503") {
		t.Fatalf("failure: %+v", atom)
	}
}

func TestFrozenConnectorContextDoesNotReloadOrDuplicateEmptySet(t *testing.T) {
	for _, present := range []bool{false, true} {
		name := "empty"
		if present {
			name = "present"
		}
		t.Run(name, func(t *testing.T) {
			frozen := []Atom{}
			if present {
				frozen = append(frozen, Atom{Name: "connector-catalog", Order: 532, Status: "present", Value: &ContextValue{Content: "frozen connector", Source: map[string]any{"kind": "connector-catalog", "form": "catalog", "key": "connected-connectors"}}})
			}
			python := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/internal/runner/capabilities" {
					w.Write([]byte(`{"status":"known","capabilities":[],"expires_at":"2099-01-01T00:00:00Z"}`))
					return
				}
				if r.URL.Path != "/internal/runner/prepare" {
					t.Errorf("unexpected Python call: %s", r.URL.Path)
					http.Error(w, "unexpected", 500)
					return
				}
				json.NewEncoder(w).Encode(map[string]any{"spec": map[string]any{"session_id": "s1", "user_id": "u", "mode": "executing"}, "atoms": frozen, "contexts_frozen": true})
			}))
			defer python.Close()
			gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/internal/runner/capabilities" {
					w.Write([]byte(`{"status":"known","capabilities":[],"expires_at":"2099-01-01T00:00:00Z"}`))
					return
				}
				switch r.URL.Path {
				case "/api/internal/runner/plugins/session-tools":
					w.Write([]byte(`{"tools":[],"tool_names":{}}`))
				case "/api/internal/runner/plugins/catalog-context":
					w.Write([]byte(`[]`))
				default:
					t.Errorf("frozen set reloaded: %s", r.URL.Path)
					http.Error(w, "unexpected", 500)
				}
			}))
			defer gateway.Close()
			c, _ := New(python.URL, make([]byte, 32))
			c.EnablePluginGateway(gateway.URL)
			prepared, err := c.PrepareRun(context.Background(), Lookup{SessionID: "s1", UserID: "u", Input: json.RawMessage(`{"start_reason":"ask-user-resume"}`)})
			if err != nil {
				t.Fatal(err)
			}
			count := 0
			for _, atom := range prepared.Atoms {
				if atom.Name == "connector-catalog" {
					count++
					if atom.Value == nil || atom.Value.Content != "frozen connector" {
						t.Fatalf("frozen source replaced: %+v", atom)
					}
				}
			}
			want := 0
			if present {
				want = 1
			}
			if count != want {
				t.Fatalf("frozen sources=%d want=%d", count, want)
			}
		})
	}
}

type connectorRoundTripper func(*http.Request) (*http.Response, error)

func (f connectorRoundTripper) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestConnectorContextKeepsFiveSecondSourceBudget(t *testing.T) {
	c, _ := New("http://python.invalid", make([]byte, 32))
	c.EnablePluginGateway("http://go.invalid")
	c.http.Transport = connectorRoundTripper(func(r *http.Request) (*http.Response, error) {
		deadline, ok := r.Context().Deadline()
		remaining := time.Until(deadline)
		if !ok || remaining <= 4*time.Second || remaining > 5*time.Second {
			t.Fatalf("source budget changed: %s", remaining)
		}
		return nil, context.DeadlineExceeded
	})
	if atom, err := c.connectorAtom(context.Background(), Lookup{SessionID: "s1"}); err != nil || atom.Status != "present" {
		t.Fatalf("timeout did not degrade: %+v", atom)
	}
}
