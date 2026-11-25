package server

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/pack"
)

func TestMiniappOpenRoutesAreRegistered(t *testing.T) {
	paths := documentPaths(t, renderAPIDocument(t, false))
	for _, permission := range pack.Permissions() {
		for _, route := range permission.Routes {
			if len(route.Response) == 0 {
				t.Errorf("%s: %s %s has no response fields", permission.Name, route.Method, route.Pattern)
			}
			if paths[route.Pattern][strings.ToLower(route.Method)] == nil {
				t.Errorf("%s: %s %s is missing from the public route table", permission.Name, route.Method, route.Pattern)
			}
		}
	}
}

func TestMiniappOpenRoutesUseGatewayDispatcher(t *testing.T) {
	cases := map[string]struct {
		query string
		body  string
	}{
		"GET /api/sessions":            {query: "limit=1&offset=0"},
		"GET /api/skill-store/catalog": {query: "limit=7"},
		"GET /api/skills/installed":    {},
		"GET /api/auth/me":             {query: "miniapp=1"},
		"POST /api/llm/chat/completions": {
			body: `{"messages":[{"role":"user","content":"hello"}],"stream":false}`,
		},
	}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := r.Method + " " + r.URL.Path
		fixture, known := cases[key]
		body, err := io.ReadAll(r.Body)
		if !known || err != nil || r.URL.RawQuery != fixture.query || string(body) != fixture.body {
			t.Errorf("unexpected Python dispatch: %s %s (body %q): %v", r.Method, r.URL, body, err)
		}
		w.Header().Set("X-Test-Dispatcher", "python")
		w.WriteHeader(http.StatusNoContent)
	}))
	defer upstream.Close()
	fallback, _, err := fallbackTarget(upstream.URL, "")
	if err != nil {
		t.Fatal(err)
	}
	db := sessionHandlerDB(t)
	if _, err := db.Exec(`CREATE TABLE pack_route(user_id TEXT, pack TEXT, session_id TEXT, ready BOOLEAN);
		INSERT INTO pack_route VALUES ('u1','case-desk','owned',TRUE)`); err != nil {
		t.Fatal(err)
	}
	handler := NewSessionHandler(db, sessionHandlerAuth(t, "u1"), t.TempDir())
	handler.packs = &pack.Store{DB: db}
	table := cloneRoutes(routes)
	for i := range table {
		if table[i].path == sessionListPath {
			table[i].handler = handler
		}
	}
	gateway := routerWithRoutes(table, fallback)
	for _, permission := range pack.Permissions() {
		for _, route := range permission.Routes {
			key := route.Method + " " + route.Pattern
			fixture, ok := cases[key]
			if !ok {
				t.Fatalf("missing dispatcher fixture for %s", key)
			}
			t.Run(key, func(t *testing.T) {
				target := route.Pattern
				if fixture.query != "" {
					target += "?" + fixture.query
				}
				r := httptest.NewRequest(route.Method, target, strings.NewReader(fixture.body))
				w := httptest.NewRecorder()
				gateway.ServeHTTP(w, r)
				if route.Pattern != sessionListPath {
					if w.Code != http.StatusNoContent || w.Header().Get("X-Test-Dispatcher") != "python" {
						t.Fatalf("expected Python dispatch, got %d %s", w.Code, w.Body)
					}
					return
				}
				if w.Code != http.StatusOK {
					t.Fatalf("expected session list, got %d %s", w.Code, w.Body)
				}
				data := decodeSessionHandlerJSON(t, w)
				items, ok := data["items"].([]any)
				if !ok || len(items) != 1 || data["limit"] != float64(1) || data["offset"] != float64(0) || data["total"] != float64(1) {
					t.Fatalf("unexpected session envelope: %v", data)
				}
				item := items[0].(map[string]any)
				for _, field := range []string{"id", "intent", "created_at", "updated_at", "status"} {
					if value, ok := item[field].(string); !ok || value == "" {
						t.Errorf("missing session field %q: %v", field, item)
					}
				}
				if item["id"] != "owned" || item["pack"] != "case-desk" || item["match"] != nil {
					t.Errorf("unexpected session projection: %v", item)
				}
			})
		}
	}
}
