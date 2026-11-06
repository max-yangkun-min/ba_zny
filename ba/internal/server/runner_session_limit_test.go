package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/userprefs"
)

func newSessionLimitTestServer(t *testing.T) (*httptest.Server, *sql.DB) {
	t.Helper()
	database, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	database.SetMaxOpenConns(1)
	t.Cleanup(func() { database.Close() })
	if _, err := database.Exec(`CREATE TABLE user_preferences(user_id TEXT, "key" TEXT, value TEXT NOT NULL, updated_at TEXT, PRIMARY KEY(user_id, "key"))`); err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	registerRunnerSessionLimit(mux, userprefs.NewStore(database, false))
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	return server, database
}

func setPreference(t *testing.T, database *sql.DB, userID, value string) {
	t.Helper()
	if _, err := database.Exec(`INSERT INTO user_preferences(user_id,"key",value) VALUES(?,?,?)`, userID, sessionLimitsKey, value); err != nil {
		t.Fatal(err)
	}
}

func requestSessionLimit(t *testing.T, server *httptest.Server, userID string) (int, int) {
	t.Helper()
	body, _ := json.Marshal(map[string]string{"user_id": userID})
	response, err := http.Post(server.URL+"/api/internal/runner/session-limit", "application/json", strings.NewReader(string(body)))
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return 0, response.StatusCode
	}
	var result struct {
		Limit int `json:"limit"`
	}
	if err := json.NewDecoder(response.Body).Decode(&result); err != nil {
		t.Fatal(err)
	}
	return result.Limit, response.StatusCode
}

func TestSessionLimitPrefersUserOverrideOverPlatformValue(t *testing.T) {
	server, database := newSessionLimitTestServer(t)
	setPreference(t, database, platformUserID, `{"max_active_sessions_per_user":16}`)
	setPreference(t, database, "alice", `{"max_active_sessions_per_user":3}`)

	if limit, _ := requestSessionLimit(t, server, "alice"); limit != 3 {
		t.Fatalf("user override ignored: got %d, want 3", limit)
	}
	if limit, _ := requestSessionLimit(t, server, "bob"); limit != 16 {
		t.Fatalf("platform value not applied: got %d, want 16", limit)
	}
}

// A user row without the key keeps the retired container fields in the same
// object, so the parser must not treat the row as the limit.
func TestSessionLimitFallsBackWhenUserRowLacksKey(t *testing.T) {
	server, database := newSessionLimitTestServer(t)
	setPreference(t, database, platformUserID, `{"max_active_sessions_per_user":8}`)
	setPreference(t, database, "alice", `{"cpu_limit_max_cores":8}`)

	if limit, _ := requestSessionLimit(t, server, "alice"); limit != 8 {
		t.Fatalf("got %d, want the platform value 8", limit)
	}
}

// A deployment that never saved the preference must still enforce the value the
// admin UI reports, otherwise the displayed configuration is a lie until someone
// saves it once.
func TestSessionLimitUsesProductDefaultWhenNothingSaved(t *testing.T) {
	server, database := newSessionLimitTestServer(t)
	if limit, _ := requestSessionLimit(t, server, "alice"); limit != platformSessionLimitDefault {
		t.Fatalf("got %d, want the product default %d", limit, platformSessionLimitDefault)
	}
	setPreference(t, database, platformUserID, `not json`)
	if limit, _ := requestSessionLimit(t, server, "alice"); limit != platformSessionLimitDefault {
		t.Fatalf("unparseable value must not drop the limit: got %d", limit)
	}
}

func TestSessionLimitRejectsInvalidValues(t *testing.T) {
	for _, value := range []string{
		`{"max_active_sessions_per_user":0}`,
		`{"max_active_sessions_per_user":-1}`,
		`{"max_active_sessions_per_user":true}`,
		`{"max_active_sessions_per_user":1.5}`,
		`{"max_active_sessions_per_user":"3"}`,
	} {
		if got := parseSessionLimit(value); got != 0 {
			t.Errorf("%s parsed as %d, want 0", value, got)
		}
	}
	if got := parseSessionLimit(`{"max_active_sessions_per_user":12}`); got != 12 {
		t.Errorf("valid value parsed as %d, want 12", got)
	}
}

func TestSessionLimitRequiresUserID(t *testing.T) {
	server, _ := newSessionLimitTestServer(t)
	response, err := http.Post(server.URL+"/api/internal/runner/session-limit", "application/json", strings.NewReader(`{"user_id":"  "}`))
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusBadRequest {
		t.Fatalf("got %d, want 400", response.StatusCode)
	}
}

func TestReadSessionLimitSurfacesStoreErrors(t *testing.T) {
	_, database := newSessionLimitTestServer(t)
	store := userprefs.NewStore(database, false)
	database.Close()
	if _, err := readSessionLimit(context.Background(), store, "alice"); err == nil {
		t.Fatal("a broken store must report an error so the runner falls back")
	}
}
