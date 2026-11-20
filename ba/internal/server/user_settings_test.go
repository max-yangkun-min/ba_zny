package server

import (
	"context"
	"database/sql"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/authtest"
	"github.com/blade-hq/blade-agent/ba/internal/host/userprefs"
	_ "modernc.org/sqlite"
)

func userSettingsFixture(t *testing.T) *userprefs.Store {
	t.Helper()
	database, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	database.SetMaxOpenConns(1)
	t.Cleanup(func() { database.Close() })
	if _, err := database.Exec(`
		CREATE TABLE user_preferences(user_id TEXT, "key" TEXT, value TEXT NOT NULL,
			updated_at TIMESTAMP, PRIMARY KEY(user_id,"key"));
		CREATE TABLE user_env_bucket(user_id TEXT, bucket TEXT, env_json TEXT NOT NULL,
			updated_at TIMESTAMP, PRIMARY KEY(user_id,bucket));
		CREATE TABLE sessions(id TEXT PRIMARY KEY, user_id TEXT, disable_tools_json TEXT)
	`); err != nil {
		t.Fatal(err)
	}
	return userprefs.NewStore(database, false)
}

func call(t *testing.T, handler http.Handler, method, target, body string, values map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	request := httptest.NewRequest(method, target, strings.NewReader(body))
	request.Header.Set("Content-Type", "application/json")
	for name, value := range values {
		request.SetPathValue(name, value)
	}
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	return response
}

func rejectingAuthClient(t *testing.T) *auth.Client {
	t.Helper()
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
	}))
	t.Cleanup(upstream.Close)
	client, err := authtest.NewClient(upstream.URL, upstream.Client())
	if err != nil {
		t.Fatal(err)
	}
	return client
}

// A preference that was never written is JSON null, not "" and not a 404.
func TestPreferenceMissingRendersNull(t *testing.T) {
	store := userSettingsFixture(t)
	handler := NewUserPreferenceHandlers(store, extraAuthClient(t, "u1")).PreferenceHandler()

	response := call(t, handler, http.MethodGet, "/api/user/preferences/absent", "", map[string]string{"key": "absent"})
	if response.Code != http.StatusOK || strings.TrimSpace(response.Body.String()) != `{"value":null}` {
		t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
	}
}

func TestPreferenceRoundTrip(t *testing.T) {
	store := userSettingsFixture(t)
	handler := NewUserPreferenceHandlers(store, extraAuthClient(t, "u1")).PreferenceHandler()

	put := call(t, handler, http.MethodPut, "/api/user/preferences/preferred_model",
		`{"value":"opus"}`, map[string]string{"key": "preferred_model"})
	if put.Code != http.StatusOK || strings.TrimSpace(put.Body.String()) != `{"value":"opus"}` {
		t.Fatalf("put status=%d body=%s", put.Code, put.Body.String())
	}
	get := call(t, handler, http.MethodGet, "/api/user/preferences/preferred_model", "",
		map[string]string{"key": "preferred_model"})
	if strings.TrimSpace(get.Body.String()) != `{"value":"opus"}` {
		t.Fatalf("get body=%s", get.Body.String())
	}
}

func TestPreferenceRejectsABodyWithoutAStringValue(t *testing.T) {
	store := userSettingsFixture(t)
	handler := NewUserPreferenceHandlers(store, extraAuthClient(t, "u1")).PreferenceHandler()

	for _, body := range []string{`{}`, `{"value":1}`, `{"value":null}`, `not json`} {
		response := call(t, handler, http.MethodPut, "/api/user/preferences/k", body, map[string]string{"key": "k"})
		if response.Code != http.StatusUnprocessableEntity {
			t.Fatalf("body %s produced status %d", body, response.Code)
		}
		if !strings.Contains(response.Body.String(), `"detail"`) {
			t.Fatalf("body %s produced %s, want a detail field", body, response.Body.String())
		}
	}
	var rows int
	if err := store.DB.QueryRow(`SELECT COUNT(*) FROM user_preferences`).Scan(&rows); err != nil || rows != 0 {
		t.Fatalf("rejected bodies wrote %d rows", rows)
	}
}

// Everything other than the exact string "true" is false in both directions,
// including a legacy "1" already in the database.
func TestPersistentDefaultNormalizesBothDirections(t *testing.T) {
	store := userSettingsFixture(t)
	handler := NewUserPreferenceHandlers(store, extraAuthClient(t, "u1")).PersistentDefaultHandler()

	get := call(t, handler, http.MethodGet, "/api/users/me/preferences/sandbox.persistent_default", "", nil)
	if strings.TrimSpace(get.Body.String()) != `{"value":"false"}` {
		t.Fatalf("unset reads as %s", get.Body.String())
	}

	for _, tc := range []struct{ sent, want string }{
		{`"true"`, "true"},
		{`"false"`, "false"},
		{`"1"`, "false"},
		{`"True"`, "false"},
		{`""`, "false"},
	} {
		put := call(t, handler, http.MethodPut, "/api/users/me/preferences/sandbox.persistent_default",
			`{"value":`+tc.sent+`}`, nil)
		want := `{"value":"` + tc.want + `"}`
		if put.Code != http.StatusOK || strings.TrimSpace(put.Body.String()) != want {
			t.Fatalf("put %s -> status=%d body=%s, want %s", tc.sent, put.Code, put.Body.String(), want)
		}
		read := call(t, handler, http.MethodGet, "/api/users/me/preferences/sandbox.persistent_default", "", nil)
		if strings.TrimSpace(read.Body.String()) != want {
			t.Fatalf("get after %s = %s, want %s", tc.sent, read.Body.String(), want)
		}
	}

	if _, err := store.DB.Exec(
		`UPDATE user_preferences SET value='1' WHERE "key"='sandbox.persistent_default'`); err != nil {
		t.Fatal(err)
	}
	legacy := call(t, handler, http.MethodGet, "/api/users/me/preferences/sandbox.persistent_default", "", nil)
	if strings.TrimSpace(legacy.Body.String()) != `{"value":"false"}` {
		t.Fatalf("legacy value reads as %s", legacy.Body.String())
	}
}

// Writing ui.hide_todo also rewrites the user's sessions; the route must reach
// the transactional store path rather than the plain upsert.
func TestHideTodoPreferenceRewritesSessions(t *testing.T) {
	store := userSettingsFixture(t)
	if _, err := store.DB.Exec(`INSERT INTO sessions VALUES ('a','u1','[]'),('b','u2','[]')`); err != nil {
		t.Fatal(err)
	}
	handler := NewUserPreferenceHandlers(store, extraAuthClient(t, "u1")).PreferenceHandler()

	put := call(t, handler, http.MethodPut, "/api/user/preferences/ui.hide_todo",
		`{"value":"true"}`, map[string]string{"key": "ui.hide_todo"})
	if put.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", put.Code, put.Body.String())
	}
	var mine, other string
	if err := store.DB.QueryRow(`SELECT disable_tools_json FROM sessions WHERE id='a'`).Scan(&mine); err != nil {
		t.Fatal(err)
	}
	if err := store.DB.QueryRow(`SELECT disable_tools_json FROM sessions WHERE id='b'`).Scan(&other); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(mine, hiddenTodoToolName) {
		t.Fatalf("owner session tools = %s", mine)
	}
	if strings.Contains(other, hiddenTodoToolName) {
		t.Fatalf("another user's session was rewritten: %s", other)
	}
}

func TestEnvBucketRoutes(t *testing.T) {
	store := userSettingsFixture(t)
	handlers := NewUserEnvHandlers(store, extraAuthClient(t, "u1"))
	list, bucket := handlers.ListHandler(), handlers.BucketHandler()

	empty := call(t, list, http.MethodGet, "/api/user/env-buckets", "", nil)
	if strings.TrimSpace(empty.Body.String()) != `[]` {
		t.Fatalf("empty listing = %s, want []", empty.Body.String())
	}

	missing := call(t, bucket, http.MethodGet, "/api/user/env-buckets/global", "", map[string]string{"bucket": "global"})
	if strings.TrimSpace(missing.Body.String()) != `{"bucket":"global","env":{}}` {
		t.Fatalf("missing bucket = %s", missing.Body.String())
	}

	put := call(t, bucket, http.MethodPut, "/api/user/env-buckets/global",
		`{"env":{"TOKEN":"abc"}}`, map[string]string{"bucket": "global"})
	if put.Code != http.StatusOK || strings.TrimSpace(put.Body.String()) != `{"bucket":"global","env":{"TOKEN":"abc"}}` {
		t.Fatalf("put status=%d body=%s", put.Code, put.Body.String())
	}

	nested := call(t, bucket, http.MethodPut, "/api/user/env-buckets/org/skill",
		`{"env":{"A":"1"}}`, map[string]string{"bucket": "org/skill"})
	if nested.Code != http.StatusOK || !strings.Contains(nested.Body.String(), `"bucket":"org/skill"`) {
		t.Fatalf("nested bucket status=%d body=%s", nested.Code, nested.Body.String())
	}

	listed := call(t, list, http.MethodGet, "/api/user/env-buckets", "", nil)
	if !strings.HasPrefix(strings.TrimSpace(listed.Body.String()), `[{"bucket":"global"`) {
		t.Fatalf("listing = %s, want ascending names", listed.Body.String())
	}

	deleted := call(t, bucket, http.MethodDelete, "/api/user/env-buckets/global", "", map[string]string{"bucket": "global"})
	if strings.TrimSpace(deleted.Body.String()) != `{"bucket":"global","status":"deleted"}` {
		t.Fatalf("delete = %s", deleted.Body.String())
	}
}

// Every message is compared in full: these strings are what the settings page
// shows the user, so a reworded one is a visible regression.
func TestEnvValidationMessagesMatchPython(t *testing.T) {
	store := userSettingsFixture(t)
	handler := NewUserEnvHandlers(store, extraAuthClient(t, "u1")).BucketHandler()

	oversized := make([]string, 0, 101)
	for i := 0; i < 101; i++ {
		oversized = append(oversized, `"K`+string(rune('a'+i%26))+string(rune('a'+i/26))+`":"v"`)
	}
	for _, tc := range []struct{ name, body, want string }{
		{"too many", `{"env":{` + strings.Join(oversized, ",") + `}}`, "env 条目数不能超过 100"},
		{"long name", `{"env":{"` + strings.Repeat("A", 129) + `":"v"}}`, "环境变量名超过 128 字符上限"},
		{"illegal name", `{"env":{"A-B":"v"}}`, `非法环境变量名: 'A-B'（须以字母或下划线开头，仅含字母、数字、下划线）`},
		{"leading digit", `{"env":{"1A":"v"}}`, `非法环境变量名: '1A'（须以字母或下划线开头，仅含字母、数字、下划线）`},
		{"long value", `{"env":{"A":"` + strings.Repeat("x", 8193) + `"}}`, "环境变量 A 的值超过 8192 字符上限"},
		{"nul byte", `{"env":{"A":"a\u0000b"}}`, "环境变量 A 的值不能包含 NUL 字节"},
	} {
		response := call(t, handler, http.MethodPut, "/api/user/env-buckets/global", tc.body,
			map[string]string{"bucket": "global"})
		if response.Code != http.StatusUnprocessableEntity {
			t.Fatalf("%s: status=%d body=%s", tc.name, response.Code, response.Body.String())
		}
		if !strings.Contains(response.Body.String(), tc.want) {
			t.Fatalf("%s: body=%s, want detail %q", tc.name, response.Body.String(), tc.want)
		}
	}
	var rows int
	if err := store.DB.QueryRow(`SELECT COUNT(*) FROM user_env_bucket`).Scan(&rows); err != nil || rows != 0 {
		t.Fatalf("a rejected body wrote %d rows", rows)
	}
}

// Python's len() counts code points. A byte-based limit would reject a value
// well inside the documented limit.
func TestEnvLimitsCountCodePoints(t *testing.T) {
	store := userSettingsFixture(t)
	handler := NewUserEnvHandlers(store, extraAuthClient(t, "u1")).BucketHandler()

	value := strings.Repeat("中", 8192)
	response := call(t, handler, http.MethodPut, "/api/user/env-buckets/global",
		`{"env":{"A":"`+value+`"}}`, map[string]string{"bucket": "global"})
	if response.Code != http.StatusOK {
		t.Fatalf("8192 code points rejected: status=%d body=%s", response.Code, response.Body.String())
	}

	tooLong := strings.Repeat("中", 8193)
	rejected := call(t, handler, http.MethodPut, "/api/user/env-buckets/global",
		`{"env":{"A":"`+tooLong+`"}}`, map[string]string{"bucket": "global"})
	if rejected.Code != http.StatusUnprocessableEntity {
		t.Fatalf("8193 code points accepted: status=%d", rejected.Code)
	}
}

// With two invalid names, the reported one must be the first in the request,
// not whichever Go's map iteration happened to visit first.
func TestEnvValidationReportsTheFirstOffenderInRequestOrder(t *testing.T) {
	store := userSettingsFixture(t)
	handler := NewUserEnvHandlers(store, extraAuthClient(t, "u1")).BucketHandler()

	for i := 0; i < 20; i++ {
		response := call(t, handler, http.MethodPut, "/api/user/env-buckets/global",
			`{"env":{"first-bad":"v","second-bad":"v"}}`, map[string]string{"bucket": "global"})
		if !strings.Contains(response.Body.String(), `'first-bad'`) {
			t.Fatalf("reported %s, want the first key in the document", response.Body.String())
		}
	}
}

// Values are written without HTML escaping so they stay byte-identical to
// Python's ensure_ascii=False output.
func TestEnvResponseDoesNotEscapeMarkup(t *testing.T) {
	store := userSettingsFixture(t)
	handler := NewUserEnvHandlers(store, extraAuthClient(t, "u1")).BucketHandler()

	response := call(t, handler, http.MethodPut, "/api/user/env-buckets/global",
		`{"env":{"A":"<b>&中</b>"}}`, map[string]string{"bucket": "global"})
	if !strings.Contains(response.Body.String(), `<b>&中</b>`) {
		t.Fatalf("body = %s, want the markup unescaped", response.Body.String())
	}
}

func TestUserSettingsRoutesRequireAuthentication(t *testing.T) {
	store := userSettingsFixture(t)
	client := rejectingAuthClient(t)

	preference := NewUserPreferenceHandlers(store, client).PreferenceHandler()
	env := NewUserEnvHandlers(store, client)
	for _, tc := range []struct {
		handler        http.Handler
		method, target string
	}{
		{preference, http.MethodGet, "/api/user/preferences/k"},
		{preference, http.MethodPut, "/api/user/preferences/k"},
		{env.ListHandler(), http.MethodGet, "/api/user/env-buckets"},
		{env.BucketHandler(), http.MethodPut, "/api/user/env-buckets/global"},
		{env.BucketHandler(), http.MethodDelete, "/api/user/env-buckets/global"},
	} {
		response := call(t, tc.handler, tc.method, tc.target, `{"value":"x","env":{}}`,
			map[string]string{"key": "k", "bucket": "global"})
		if response.Code != http.StatusUnauthorized {
			t.Fatalf("%s %s status=%d, want 401", tc.method, tc.target, response.Code)
		}
	}
	var rows int
	if err := store.DB.QueryRow(`SELECT COUNT(*) FROM user_env_bucket`).Scan(&rows); err != nil || rows != 0 {
		t.Fatalf("an unauthenticated request wrote %d rows", rows)
	}
}

// The batch read answers every requested key, keeps a missing one as null and
// never exposes a key the caller did not name.
func TestPreferencesBatchReadsOnlyTheNamedKeys(t *testing.T) {
	store := userSettingsFixture(t)
	for _, row := range []struct{ user, key, value string }{
		{"u1", "preferred_model", "opus"},
		{"u1", "sandbox.persistent_default", "1"},
		{"u1", "daemon.key", "secret"},
		{"u2", "ui.hide_todo", "true"},
	} {
		if err := store.SetPreference(t.Context(), row.user, row.key, row.value); err != nil {
			t.Fatal(err)
		}
	}
	handler := NewUserPreferenceHandlers(store, extraAuthClient(t, "u1")).PreferencesHandler()

	response := call(t, handler, http.MethodGet,
		"/api/user/preferences?key=preferred_model&key=ui.hide_todo&key=sandbox.persistent_default&key=preferred_model", "", nil)
	want := `{"values":{"preferred_model":"opus","sandbox.persistent_default":"1","ui.hide_todo":null}}`
	if response.Code != http.StatusOK || strings.TrimSpace(response.Body.String()) != want {
		t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
	}

	for _, target := range []string{"/api/user/preferences", "/api/user/preferences?key="} {
		if response := call(t, handler, http.MethodGet, target, "", nil); response.Code != http.StatusUnprocessableEntity {
			t.Fatalf("%s -> %d, want 422", target, response.Code)
		}
	}
	tooMany := "/api/user/preferences?" + strings.Repeat("key=k&", maxPreferenceBatchKeys)
	for i := 0; i <= maxPreferenceBatchKeys; i++ {
		tooMany += "key=k" + strconv.Itoa(i) + "&"
	}
	if response := call(t, handler, http.MethodGet, tooMany, "", nil); response.Code != http.StatusUnprocessableEntity {
		t.Fatalf("oversized batch -> %d, want 422", response.Code)
	}
}

func TestStylePreferenceRejectsGenericWritesAndKeepsReads(t *testing.T) {
	store := userSettingsFixture(t)
	if err := store.SetPreference(context.Background(), "u1", "style.current", "full"); err != nil {
		t.Fatal(err)
	}
	handler := NewUserPreferenceHandlers(store, extraAuthClient(t, "u1")).PreferenceHandler()
	for _, value := range []string{"chat-only", "missing"} {
		res := call(t, handler, "PUT", "/api/user/preferences/style.current", `{"value":"`+value+`"}`, map[string]string{"key": "style.current"})
		if res.Code != 422 || !strings.Contains(res.Body.String(), "风格") {
			t.Fatal(res.Code, res.Body)
		}
	}
	res := call(t, handler, "GET", "/api/user/preferences/style.current", "", map[string]string{"key": "style.current"})
	if res.Code != 200 || !strings.Contains(res.Body.String(), `"full"`) {
		t.Fatal(res.Code, res.Body)
	}
}
