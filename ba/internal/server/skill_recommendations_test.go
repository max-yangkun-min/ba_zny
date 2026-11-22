package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/hubclient"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/host/users"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestSkillRecommendationsSearchAndRendering(t *testing.T) {
	for query, want := range map[string]bool{
		" /请帮我实现一个设计": false, " hello！！！？？？ ": false, "怎么实现": false,
		"帮我查一个问题": false, "怎么实现一个功能": true, "abcdefgh？": true,
		"abcdefghi": false, "abcdefghijklmnopqr": true, "please REVIEW": true,
	} {
		if got := shouldAutoSearch(query); got != want {
			t.Errorf("shouldAutoSearch(%q) = %v, want %v", query, got, want)
		}
	}
	content := renderSkillRecommendations("原始   query", []hubclient.Skill{
		{ID: "fallback"}, {ID: "", Name: "a&\"'", Description: `<" '&>`, Installed: true},
		{ID: "b", Installed: true}, {ID: "c", Installed: true}, {ID: "d", Installed: true},
		{ID: "e", Installed: true}, {ID: "b", Description: "duplicate", Installed: true},
	})
	if !strings.HasPrefix(content, "以下资料根据 query 「原始   query」召回。\n") ||
		!strings.Contains(content, `<skill id="a&amp;&quot;&#x27;" source="Blade Hub" status="已安装" action="blade hub skill use a&amp;&quot;&#x27;">&lt;" '&amp;&gt;</skill>`) ||
		strings.Count(content, "<skill ") != 5 || strings.Contains(content, "duplicate") || strings.Contains(content, "fallback") {
		t.Fatalf("unexpected recommendations:\n%s", content)
	}
}

func TestSkillRecommendationRouteUsesManagedPATThenFallback(t *testing.T) {
	db := sessionHandlerDB(t)
	_, err := db.Exec(`CREATE TABLE user_api_keys(user_id TEXT, revoked_at TEXT, plaintext TEXT, key_prefix TEXT, managed BOOLEAN, created_at TEXT);
		INSERT INTO user_api_keys VALUES
		('u1', NULL, 'sk-blade-v3-newer', 'sk-blade-v3-', FALSE, '2026-10-01'),
		('u1', NULL, 'sk-blade-v3-managed', 'sk-blade-v3-', TRUE, '2026-01-01'),
		('u1', 'revoked', 'sk-blade-v3-revoked', 'sk-blade-v3-', TRUE, '2026-11-01');`)
	if err != nil {
		t.Fatal(err)
	}
	var calls atomic.Int32
	credentials := make(chan string, 5)
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		credentials <- r.Header.Get("Authorization")
		_, _ = w.Write([]byte(`{"results":[{"id":"example","name":"example","title":"Title","display_name":"Display","description":"desc","score":0.8,"is_installed":true}]}`))
	}))
	defer hub.Close()
	t.Setenv("BLADE_SERVICE_HUB_URL", hub.URL)
	reader := sessions.NewReader(db, sessions.SQLite)
	mux := http.NewServeMux()
	registerSkillRecommendations(mux, reader, &users.Store{DB: db})
	call := func(user, fields string, wantCode int) serverapi.Atom {
		t.Helper()
		body := `{"session_id":"owned","user_id":"` + user + `","is_root":true,"start_reason":"user","registry_token":"fallback","search_query":"please REVIEW","display_query":"原文",` + fields + `}`
		req := httptest.NewRequest(http.MethodPost, "/api/internal/runner/skill-recommendations", strings.NewReader(body))
		resp := httptest.NewRecorder()
		mux.ServeHTTP(resp, req)
		if resp.Code != wantCode {
			t.Fatalf("status %d: %s", resp.Code, resp.Body.String())
		}
		var atom serverapi.Atom
		if wantCode == http.StatusOK {
			if err := json.Unmarshal(resp.Body.Bytes(), &atom); err != nil {
				t.Fatal(err)
			}
		}
		return atom
	}
	call("u2", `"registry_allowed":true`, http.StatusForbidden)
	if atom := call("u1", `"registry_allowed":false`, http.StatusOK); atom.Status != "absent" || calls.Load() != 0 {
		t.Fatalf("disabled registry searched Hub: %+v", atom)
	}
	if atom := call("u1", `"registry_allowed":true`, http.StatusOK); atom.Status != "present" || calls.Load() != 1 {
		t.Fatalf("managed lookup failed: %+v", atom)
	}
	if auth := <-credentials; auth != "Bearer sk-blade-v3-managed" {
		t.Fatalf("picked wrong PAT: %s", auth)
	}
	if _, err := db.Exec(`UPDATE user_api_keys SET plaintext='invalid' WHERE managed IS TRUE AND revoked_at IS NULL`); err != nil {
		t.Fatal(err)
	}
	if atom := call("u1", `"registry_allowed":true`, http.StatusOK); atom.Status != "present" || calls.Load() != 2 {
		t.Fatalf("fallback lookup failed: %+v", atom)
	}
	if auth := <-credentials; auth != "Bearer fallback" {
		t.Fatalf("did not fall back after invalid first PAT: %s", auth)
	}
	if _, err := db.Exec(`DROP TABLE user_api_keys`); err != nil {
		t.Fatal(err)
	}
	if atom := call("u1", `"registry_allowed":true`, http.StatusOK); atom.Status != "unavailable" ||
		atom.UnavailableRetention != "baseline" || calls.Load() != 2 {
		t.Fatalf("DB failure was not degraded: %+v", atom)
	}
	t.Setenv("BLADE_SERVICE_HUB_URL", "")
	mux = http.NewServeMux()
	registerSkillRecommendations(mux, reader, &users.Store{DB: db})
	if atom := call("u1", `"registry_allowed":true`, http.StatusOK); atom.Status != "absent" {
		t.Fatalf("offline request attempted DB PAT lookup: %+v", atom)
	}
}
