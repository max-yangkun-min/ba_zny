package server

import (
	"context"
	"database/sql"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionconsole"
	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
	_ "modernc.org/sqlite"
)

func TestConsoleAdminDecisionAndRouteGates(t *testing.T) {
	db, e := sql.Open("sqlite", ":memory:")
	if e != nil {
		t.Fatal(e)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	db.Exec(`CREATE TABLE user_admins(user_id TEXT PRIMARY KEY,source TEXT)`)
	db.Exec(`INSERT INTO user_admins VALUES('user','oauth')`)
	h := &sessionConsoleHandler{database: db}
	no := false
	yes := true
	cases := []struct {
		name   string
		claims bladeauth.Claims
		source string
		want   bool
	}{
		{"OAuth grant", bladeauth.Claims{IsAdmin: &yes}, "oauth", true},
		{"OAuth revoke", bladeauth.Claims{IsAdmin: &no}, "oauth", false},
		{"manual survives OAuth revoke", bladeauth.Claims{IsAdmin: &no}, "manual", true},
		{"no declaration uses existing grant", bladeauth.Claims{}, "bootstrap", true},
		{"role is an exact name", bladeauth.Claims{Role: "not admin"}, "oauth", false},
		{"array role is an exact name", bladeauth.Claims{Roles: []string{"not admin"}}, "oauth", false},
		{"role grant", bladeauth.Claims{Roles: []string{"admin"}}, "oauth", true},
	}
	t.Setenv("BLADE_ADMIN_USER_IDS", "")
	t.Setenv("BLADE_ADMIN_EMAILS", "")
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			db.Exec(`UPDATE user_admins SET source=?`, tc.source)
			got, e := h.admin(context.Background(), "user", &tc.claims)
			if e != nil || got != tc.want {
				t.Fatalf("got %v %v", got, e)
			}
		})
	}
	h.identity = func(context.Context, *http.Request) (string, *bladeauth.Claims, error) {
		return "ordinary", &bladeauth.Claims{IsAdmin: &no}, nil
	}
	for _, path := range []string{"/api/sessions/console/sandboxes", "/api/sessions/console/users", "/api/sessions/console/snapshot", "/api/sessions/console/opaque/series"} {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		if w.Code != 403 {
			t.Fatalf("%s: %d", path, w.Code)
		}
	}
	if _, e := db.Exec(`
		CREATE TABLE sessions (id TEXT, user_id TEXT, intent TEXT, status TEXT, created_at TEXT, updated_at TEXT, model TEXT, solution_id TEXT);
		CREATE TABLE users (id TEXT, username TEXT, display_name TEXT);
		CREATE TABLE agent_board_session (session_id TEXT, board_task_id INTEGER, session_type TEXT);
	`); e != nil {
		t.Fatal(e)
	}
	h.service, e = sessionconsole.New(db, t.TempDir(), "node", nil, nil)
	if e != nil {
		t.Fatal(e)
	}
	ctx, cancel := context.WithCancel(context.Background())
	service := h.service
	go service.Run(ctx)
	t.Cleanup(func() {
		cancel()
		service.Wait()
	})
	h.identity = func(context.Context, *http.Request) (string, *bladeauth.Claims, error) {
		return "admin", &bladeauth.Claims{IsAdmin: &yes}, nil
	}
	for _, tc := range []struct {
		query string
		code  int
	}{{"?target_user_id=all", 200}, {"?run_state=completed", 422}, {"?page_size=101", 422}, {"?node_id=another", 409}} {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("GET", "/api/sessions/console/sandboxes"+tc.query, nil))
		if w.Code != tc.code {
			t.Fatalf("sandbox %s: %d %s", tc.query, w.Code, w.Body.String())
		}
	}

	h.identity = func(context.Context, *http.Request) (string, *bladeauth.Claims, error) {
		return "", nil, auth.ErrUnauthorized
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("GET", "/api/sessions/console", nil))
	if w.Code != 401 {
		t.Fatal(w.Code)
	}
}
func TestConsoleRoutesExplicitlyOwned(t *testing.T) {
	for _, path := range []string{"/api/sessions/console/sandboxes", "/api/sessions/console", "/api/sessions/console/users", "/api/sessions/console/snapshot", "/api/sessions/console/id/series"} {
		r := httptest.NewRequest("GET", path, nil)
		found := false
		for _, candidate := range routes {
			if routeServesRequest(candidate, r) && strings.Contains(candidate.path, "/console") {
				found = true
				break
			}
		}
		if !found {
			t.Fatalf("not Go owned: %s", path)
		}
	}
}

func TestConsoleIdentityReusesSingleVerifiedClaims(t *testing.T) {
	verifier := &fakeVerifier{claims: claimsFor("console-viewer")}
	chain, _ := newTestChain(t, verifier, &fakeLicense{})
	id, claims, err := chain.consoleIdentity(context.Background(), bearer("token"))
	if err != nil || id == "" || claims != verifier.claims || verifier.calls.Load() != 1 {
		t.Fatalf("identity verified more than once or lost claims: %q %+v %v calls=%d", id, claims, err, verifier.calls.Load())
	}
}
