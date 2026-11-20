package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/modelcatalog"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/host/userprefs"
	"github.com/blade-hq/blade-agent/ba/internal/socketiogateway"

	_ "modernc.org/sqlite"
)

func newTestPrefs(t *testing.T) *userprefs.Store {
	t.Helper()
	database, err := sql.Open("sqlite", "file:"+t.TempDir()+"/prefs.db")
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	t.Cleanup(func() { _ = database.Close() })
	if _, err := database.Exec(`CREATE TABLE user_preferences (
		user_id TEXT NOT NULL, "key" TEXT NOT NULL, value TEXT NOT NULL,
		updated_at TEXT NOT NULL, PRIMARY KEY(user_id, "key"))`); err != nil {
		t.Fatalf("create preferences table: %v", err)
	}
	return userprefs.NewStore(database, false)
}

func setPlatformPreference(t *testing.T, prefs *userprefs.Store, key, value string) {
	t.Helper()
	if err := prefs.SetPreference(context.Background(), platformUserID, key, value); err != nil {
		t.Fatalf("set preference %s: %v", key, err)
	}
}

func serveRuntimeConfig(t *testing.T, handler http.Handler) map[string]any {
	t.Helper()
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, runtimeConfigPath, nil))
	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	var payload map[string]any
	if err := json.Unmarshal(recorder.Body.Bytes(), &payload); err != nil {
		t.Fatalf("decode: %v", err)
	}
	return payload
}

func TestRuntimeConfigDefaults(t *testing.T) {
	prefs := newTestPrefs(t)
	handler := NewRuntimeConfigHandler(prefs, nil, nil)
	handler.env = func(string) string { return "" }

	payload := serveRuntimeConfig(t, handler.Handler())

	// Every field must be present: the frontend reads them unconditionally.
	for _, field := range []string{
		"sentryDsn", "sentryEnvironment", "asrEnabled", "asrProvider", "gisMapUrl",
		"bladeOsPath", "publicSharingEnabled", "memoryEnabled", "checkpointsEnabled",
		"navTabs", "siteVisitsVisible", "siteNotice", "hubEnabled", "osEnabled",
	} {
		if _, ok := payload[field]; !ok {
			t.Fatalf("missing field %q in %v", field, payload)
		}
	}
	if payload["memoryEnabled"] != true {
		t.Fatalf("memoryEnabled=%v", payload["memoryEnabled"])
	}
	if payload["asrProvider"] != "volcengine" {
		t.Fatalf("asrProvider=%v", payload["asrProvider"])
	}
	if tabs, ok := payload["navTabs"].([]any); !ok || len(tabs) != 0 {
		t.Fatalf("navTabs must be an empty array, got %#v", payload["navTabs"])
	}
}

func TestRuntimeConfigFromEnvironment(t *testing.T) {
	prefs := newTestPrefs(t)
	env := map[string]string{
		"BLADE_GIS_MAP_URL":         "https://gis.test/map",
		"BLADE_OS_PATH":             "/os",
		"BLADE_PUBLIC_SHARING":      "TRUE",
		"BLADE_CHECKPOINTS_ENABLED": "true",
		"SENTRY_DSN":                "https://sentry.test/1",
	}
	handler := NewRuntimeConfigHandler(prefs, nil, nil)
	handler.env = func(key string) string { return env[key] }

	payload := serveRuntimeConfig(t, handler.Handler())
	if payload["gisMapUrl"] != "https://gis.test/map" || payload["bladeOsPath"] != "/os" {
		t.Fatalf("payload=%v", payload)
	}
	if payload["publicSharingEnabled"] != true || payload["checkpointsEnabled"] != true {
		t.Fatalf("boolean flags=%v", payload)
	}
	if payload["sentryDsn"] != "https://sentry.test/1" {
		t.Fatalf("sentryDsn=%v", payload["sentryDsn"])
	}
}

func TestRuntimeConfigStoredValuesWinOverEnvironment(t *testing.T) {
	prefs := newTestPrefs(t)
	setPlatformPreference(t, prefs, preferenceSentrySettings, `{"dsn":"https://stored.test/2","environment":"prod"}`)
	handler := NewRuntimeConfigHandler(prefs, nil, nil)
	handler.env = func(key string) string {
		if key == "SENTRY_DSN" {
			return "https://env.test/1"
		}
		return ""
	}
	payload := serveRuntimeConfig(t, handler.Handler())
	if payload["sentryDsn"] != "https://stored.test/2" {
		t.Fatalf("stored sentry must win: %v", payload["sentryDsn"])
	}
}

func TestRuntimeConfigASRAvailabilityByProvider(t *testing.T) {
	cases := map[string]struct {
		stored string
		want   bool
	}{
		"volcengine with key": {`{"provider":"volcengine","api_key":"k"}`, true},
		"volcengine no key":   {`{"provider":"volcengine"}`, false},
		"qwen with base":      {`{"provider":"qwen","base_url":"https://q.test"}`, true},
		"qwen no base":        {`{"provider":"qwen"}`, false},
		"unknown provider":    {`{"provider":"other","api_key":"k"}`, false},
	}
	for name, testCase := range cases {
		t.Run(name, func(t *testing.T) {
			prefs := newTestPrefs(t)
			setPlatformPreference(t, prefs, preferenceASRSettings, testCase.stored)
			handler := NewRuntimeConfigHandler(prefs, nil, nil)
			handler.env = func(string) string { return "" }
			payload := serveRuntimeConfig(t, handler.Handler())
			if payload["asrEnabled"] != testCase.want {
				t.Fatalf("asrEnabled=%v want %v", payload["asrEnabled"], testCase.want)
			}
		})
	}
}

func TestRuntimeConfigCorruptPreferenceFallsBack(t *testing.T) {
	prefs := newTestPrefs(t)
	for _, key := range []string{preferenceNavSettings, preferenceSentrySettings, preferenceASRSettings, preferenceSiteVisits, preferenceSiteNotice} {
		setPlatformPreference(t, prefs, key, "{not json")
	}
	handler := NewRuntimeConfigHandler(prefs, nil, nil)
	handler.env = func(string) string { return "" }

	// A corrupt preference must not fail the route: the frontend swallows
	// errors and would lose every switch.
	payload := serveRuntimeConfig(t, handler.Handler())
	if tabs, ok := payload["navTabs"].([]any); !ok || len(tabs) != 0 {
		t.Fatalf("navTabs=%#v", payload["navTabs"])
	}
	if payload["siteVisitsVisible"] != false {
		t.Fatalf("siteVisitsVisible=%v", payload["siteVisitsVisible"])
	}
	if notice, ok := payload["siteNotice"].(map[string]any); !ok || notice["enabled"] != false || notice["notice_id"] != "" {
		t.Fatalf("siteNotice=%#v", payload["siteNotice"])
	}
}

func TestRuntimeConfigNavTabsAndSiteVisits(t *testing.T) {
	prefs := newTestPrefs(t)
	setPlatformPreference(t, prefs, preferenceNavSettings, `{"schema_version":1,"tabs":[{"id":"kb","name":"知识库","visible":true}]}`)
	setPlatformPreference(t, prefs, preferenceSiteVisits, `{"visible":true}`)
	handler := NewRuntimeConfigHandler(prefs, nil, nil)
	handler.env = func(string) string { return "" }

	payload := serveRuntimeConfig(t, handler.Handler())
	tabs, ok := payload["navTabs"].([]any)
	if !ok || len(tabs) != 1 {
		t.Fatalf("navTabs=%#v", payload["navTabs"])
	}
	tab, _ := tabs[0].(map[string]any)
	if tab["id"] != "kb" || tab["name"] != "知识库" {
		t.Fatalf("tab=%v", tab)
	}
	if payload["siteVisitsVisible"] != true {
		t.Fatalf("siteVisitsVisible=%v", payload["siteVisitsVisible"])
	}
}

func TestRuntimeConfigSiteNotice(t *testing.T) {
	prefs := newTestPrefs(t)
	setPlatformPreference(t, prefs, preferenceSiteNotice,
		`{"schema_version":1,"enabled":true,"title":" 维护通知 ","body":"周五 22:00 停机","notice_id":"abc"}`)
	handler := NewRuntimeConfigHandler(prefs, nil, nil)
	handler.env = func(string) string { return "" }

	notice, ok := serveRuntimeConfig(t, handler.Handler())["siteNotice"].(map[string]any)
	if !ok || notice["enabled"] != true || notice["title"] != "维护通知" ||
		notice["body"] != "周五 22:00 停机" || notice["notice_id"] != "abc" {
		t.Fatalf("siteNotice=%#v", notice)
	}

	// 关闭开关或内容为空时都不展示，前端不必再判一次内容。
	for _, raw := range []string{
		`{"schema_version":1,"enabled":false,"title":"维护通知","body":"","notice_id":"abc"}`,
		`{"schema_version":1,"enabled":true,"title":"  ","body":"","notice_id":"abc"}`,
	} {
		setPlatformPreference(t, prefs, preferenceSiteNotice, raw)
		notice, _ := serveRuntimeConfig(t, handler.Handler())["siteNotice"].(map[string]any)
		if notice["enabled"] != false {
			t.Fatalf("siteNotice=%#v for %s", notice, raw)
		}
	}
}

func TestRuntimeConfigOptionalServicesToggle(t *testing.T) {
	prefs := newTestPrefs(t)
	handler := NewRuntimeConfigHandler(prefs, nil, nil)
	env := map[string]string{serviceEnvHub: "https://hub.test"}
	handler.env = func(key string) string { return env[key] }
	payload := serveRuntimeConfig(t, handler.Handler())
	if payload["hubEnabled"] != true || payload["osEnabled"] != false {
		t.Fatalf("hub=%v os=%v", payload["hubEnabled"], payload["osEnabled"])
	}
}

func TestRuntimeConfigRejectsNonGet(t *testing.T) {
	prefs := newTestPrefs(t)
	handler := NewRuntimeConfigHandler(prefs, nil, nil)
	handler.env = func(string) string { return "" }
	recorder := httptest.NewRecorder()
	handler.Handler().ServeHTTP(recorder, httptest.NewRequest(http.MethodPost, runtimeConfigPath, nil))
	if recorder.Code != http.StatusMethodNotAllowed {
		t.Fatalf("status=%d", recorder.Code)
	}
}

// modelsHandler builds the models route with a stub upstream so the cache logic
// can be tested without a Python worker.
func modelsHandler(t *testing.T, calls *int32, payload string) http.Handler {
	t.Helper()
	store := newCatalogStore(t)
	upstream := func(ctx context.Context, scope modelcatalog.Scope) (string, error) {
		atomic.AddInt32(calls, 1)
		return payload, nil
	}
	service := modelcatalog.NewService(store, upstream)
	prefs := newTestPrefs(t)
	handler := NewRuntimeConfigHandler(prefs, service, nil)
	handler.env = func(string) string { return "" }
	return handler.ModelsHandler()
}

func serveModelsRaw(t *testing.T, handler http.Handler) (int, string) {
	t.Helper()
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, modelsConfigPath, nil))
	return recorder.Code, recorder.Body.String()
}

func TestModelsHandlerPassesPythonPayloadThroughUnchanged(t *testing.T) {
	// The response is Python's output verbatim. Guessing the shape in Go is what
	// broke the first attempt, so this test pins "no reshaping".
	payload := `{"default":"m","thinkingAvailable":true,"models":[` +
		`{"id":"m","label":"Model · provider","inputModalities":["text","image"],` +
		`"supportsImage":true,"thinkingAvailable":true,"reasoningLevels":["off","high"],` +
		`"defaultReasoningLevel":"high","serviceModelId":"m"}],` +
		`"unavailableProviderIds":["provider-b"],"unavailableModelIds":["x:Batch"]}`
	var calls int32
	handler := modelsHandler(t, &calls, payload)

	status, body := serveModelsRaw(t, handler)
	if status != http.StatusOK {
		t.Fatalf("status=%d", status)
	}
	if body != payload {
		t.Fatalf("payload was reshaped:\n got %s\nwant %s", body, payload)
	}
	if calls != 1 {
		t.Fatalf("upstream calls=%d", calls)
	}
}

func TestModelsHandlerServesFromCacheWithinWindow(t *testing.T) {
	var calls int32
	handler := modelsHandler(t, &calls, `{"models":[]}`)
	for i := 0; i < 3; i++ {
		if status, _ := serveModelsRaw(t, handler); status != http.StatusOK {
			t.Fatalf("status=%d", status)
		}
	}
	if calls != 1 {
		t.Fatalf("a fresh entry must not re-query Python: calls=%d", calls)
	}
}

func TestModelsHandlerReportsUpstreamFailure(t *testing.T) {
	store := newCatalogStore(t)
	upstream := func(context.Context, modelcatalog.Scope) (string, error) {
		return "", errors.New("python down")
	}
	service := modelcatalog.NewService(store, upstream)
	prefs := newTestPrefs(t)
	handler := NewRuntimeConfigHandler(prefs, service, nil)
	handler.env = func(string) string { return "" }

	// Nothing cached and Python unreachable: an empty model list would read as
	// "no models configured", so this must be a visible failure.
	status, body := serveModelsRaw(t, handler.ModelsHandler())
	if status != http.StatusBadGateway {
		t.Fatalf("status=%d body=%s", status, body)
	}
}

func TestModelsHandlerRejectsNonGet(t *testing.T) {
	var calls int32
	handler := modelsHandler(t, &calls, `{"models":[]}`)
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodPost, modelsConfigPath, nil))
	if recorder.Code != http.StatusMethodNotAllowed {
		t.Fatalf("status=%d", recorder.Code)
	}
}

func newCatalogStore(t *testing.T) *modelcatalog.Store {
	t.Helper()
	database, err := sql.Open("sqlite", "file:"+t.TempDir()+"/catalog.db")
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	t.Cleanup(func() { _ = database.Close() })
	store, err := modelcatalog.NewStore(context.Background(), database, false)
	if err != nil {
		t.Fatalf("new catalog store: %v", err)
	}
	return store
}

func TestModelsHandlerDoesNotRetryUpstreamOnColdFailure(t *testing.T) {
	// Payload already asked Python for an uncached key; a second call would
	// double every request's latency while Python is down.
	var calls int32
	store := newCatalogStore(t)
	upstream := func(context.Context, modelcatalog.Scope) (string, error) {
		atomic.AddInt32(&calls, 1)
		return "", errors.New("python down")
	}
	service := modelcatalog.NewService(store, upstream)
	prefs := newTestPrefs(t)
	handler := NewRuntimeConfigHandler(prefs, service, nil)
	handler.env = func(string) string { return "" }

	status, _ := serveModelsRaw(t, handler.ModelsHandler())
	if status != http.StatusBadGateway {
		t.Fatalf("status=%d", status)
	}
	if calls != 1 {
		t.Fatalf("cold failure must call Python once, got %d", calls)
	}
}

type catalogTestIdentity struct{}

func (catalogTestIdentity) ResolveUserID(_ context.Context, r *http.Request, _ bool) (string, error) {
	return r.Header.Get("X-Test-User"), nil
}

func TestModelsHandlerKeepsPersonalModelsInThePythonPayload(t *testing.T) {
	// Personal models are merged into the payload by Python, which is the only
	// place that can resolve their dialect-derived option fields. Go must pass
	// the payload through untouched and key the cache on the caller's own saved
	// configuration, so a user editing their models sees the change.
	prefs := newTestPrefs(t)
	if _, err := prefs.DB.Exec(`CREATE TABLE personal_models (user_id TEXT, id TEXT, model TEXT);
		INSERT INTO personal_models VALUES ('alice','provider-1::a','alice-model')`); err != nil {
		t.Fatal(err)
	}
	var upstreamCalls int
	catalog := modelcatalog.NewService(newCatalogStore(t), func(_ context.Context, scope modelcatalog.Scope) (string, error) {
		upstreamCalls++
		switch scope.UserID {
		case "alice":
			return `{"default":"platform","models":[{"id":"platform","label":"Platform"},{"id":"provider-1::a","label":"alice-model（个人）","thinkingAvailable":true,"reasoningLevels":["low","high"],"supportsImage":true}]}`, nil
		case "bob":
			return `{"default":"platform","models":[{"id":"platform","label":"Platform"}]}`, nil
		default:
			return `{"default":"platform","models":[{"id":"platform","label":"Platform"}]}`, nil
		}
	})
	authClient := auth.NewClient(catalogTestIdentity{})
	handler := NewRuntimeConfigHandler(prefs, catalog, authClient).ModelsHandler()
	request := func(user string) string {
		r := httptest.NewRequest(http.MethodGet, modelsConfigPath, nil)
		r.Header.Set("X-Test-User", user)
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if w.Code != http.StatusOK {
			t.Fatalf("status %d: %s", w.Code, w.Body.String())
		}
		return w.Body.String()
	}

	alice := request("alice")
	if !strings.Contains(alice, `"thinkingAvailable":true`) || !strings.Contains(alice, `"supportsImage":true`) {
		t.Fatalf("configured thinking and vision were dropped: %s", alice)
	}
	if bob := request("bob"); strings.Contains(bob, "provider-1::a") {
		t.Fatalf("alice's model leaked to bob: %s", bob)
	}

	// Changing a user's saved configuration must miss the cache.
	if err := prefs.SetPreference(context.Background(), "alice", preferenceRuntimeModelConfig, `{"schema_version":2}`); err != nil {
		t.Fatal(err)
	}
	before := upstreamCalls
	request("alice")
	if upstreamCalls == before {
		t.Fatalf("a changed personal configuration did not invalidate the cache")
	}
}

func TestModelAdmissionUsesCurrentUserAndConfiguration(t *testing.T) {
	ctx := context.Background()
	prefs := newTestPrefs(t)
	store := newCatalogStore(t)
	calls := 0
	payload := `{"default":"provider-a::flash","models":[{"id":"provider-a::flash"}]}`
	service := modelcatalog.NewService(store, func(_ context.Context, scope modelcatalog.Scope) (string, error) {
		calls++
		if scope.UserID != "u1" || scope.Token == "" || scope.Header["X-User-ID"] != "u1" {
			t.Fatalf("scope lost identity %+v", scope)
		}
		return payload, nil
	})
	h := NewRuntimeConfigHandler(prefs, service, nil)
	db := sessionHandlerDB(t)
	reader := sessions.NewReader(db, sessions.SQLite)
	validate := h.inputModelValidator(reader)
	identity := socketiogateway.Identity{UserID: "u1", Token: "first"}
	// An unbound session uses the platform default, then a bound removed model
	// must be rejected rather than silently falling back to that default.
	if err := validate(ctx, identity, "owned", nil); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("UPDATE sessions SET model='removed' WHERE id='owned'"); err != nil {
		t.Fatal(err)
	}
	if err := validate(ctx, identity, "owned", nil); err == nil {
		t.Fatal("removed session binding accepted")
	}
	blank := " "
	if err := validate(ctx, identity, "owned", &blank); err == nil {
		t.Fatal("blank override bypassed removed session binding")
	}
	explicit := "provider-a::flash"
	if err := validate(ctx, identity, "owned", &explicit); err != nil {
		t.Fatal(err)
	}
	if calls != 1 {
		t.Fatalf("hot admission reread Python: %d", calls)
	}
	// The UI cache stays keyed by user across credential rotation.
	scope := modelScope(identity.UserID, identity.Token)
	key, err := h.cacheKey(ctx, scope)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.Payload(ctx, key, scope); err != nil || calls != 1 {
		t.Fatalf("UI missed same scope: calls=%d err=%v", calls, err)
	}
	identity.Token = "rotated"
	rotatedScope := modelScope(identity.UserID, identity.Token)
	if rotatedKey, err := h.cacheKey(ctx, rotatedScope); err != nil || rotatedKey != key {
		t.Fatalf("rotated credential changed the user cache key: %q %v", rotatedKey, err)
	}
	if _, err := service.Payload(ctx, key, rotatedScope); err != nil || calls != 1 {
		t.Fatalf("UI fetched again after credential rotation: calls=%d err=%v", calls, err)
	}
	if err := validate(ctx, identity, "owned", &explicit); err != nil || calls != 1 {
		t.Fatalf("admission fetched again after credential rotation: calls=%d err=%v", calls, err)
	}
	payload = `{"default":"other","models":[{"id":"other"}]}`
	if err := prefs.SetPreference(ctx, platformUserID, preferenceRuntimeModelConfig, `{"providers":{"provider-a":{"models":[]}}}`); err != nil {
		t.Fatal(err)
	}
	if err := validate(ctx, identity, "owned", &explicit); err == nil || calls != 2 {
		t.Fatalf("configuration change reused catalogue: calls=%d err=%v", calls, err)
	}
}

func TestPersonalModelAdmissionRequiresSessionAndModelOwnership(t *testing.T) {
	prefs := newTestPrefs(t)
	if _, err := prefs.DB.Exec(`
		CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL);
		INSERT INTO sessions VALUES ('alice-session', 'alice'), ('bob-session', 'bob');
		CREATE TABLE personal_models (user_id TEXT, id TEXT, PRIMARY KEY (user_id, id));
		INSERT INTO personal_models VALUES ('alice', 'provider-1::alice'), ('bob', 'provider-2::bob');
	`); err != nil {
		t.Fatal(err)
	}
	// Ownership is read from each user's saved model configuration, not from a
	// name prefix, so the admission check follows providers being added/removed.
	config := func(routeIDs ...string) string {
		overrides := make([]string, 0, len(routeIDs))
		for _, id := range routeIDs {
			overrides = append(overrides, `"`+id+`":{"config_id":"`+id+`","model_id":"`+id+`"}`)
		}
		return `{"schema_version":2,"providers":{"provider-1":{"name":"p"}},"model_overrides":{` + strings.Join(overrides, ",") + `}}`
	}
	ctx := context.Background()
	for user, ids := range map[string][]string{
		"alice": {"provider-1::alice"},
		"bob":   {"provider-2::bob"},
	} {
		if err := prefs.SetPreference(ctx, user, preferenceRuntimeModelConfig, config(ids...)); err != nil {
			t.Fatal(err)
		}
	}
	handler := NewRuntimeConfigHandler(prefs, modelcatalog.NewService(newCatalogStore(t), func(context.Context, modelcatalog.Scope) (string, error) {
		return `{"default":"platform","models":[{"id":"platform"}]}`, nil
	}), nil)
	validate := handler.inputModelValidator(nil)
	for _, tc := range []struct {
		name, user, session, model string
		allowed                    bool
	}{
		{"owned", "alice", "alice-session", "provider-1::alice", true},
		{"other model", "alice", "alice-session", "provider-2::bob", false},
		{"other session", "alice", "bob-session", "provider-1::alice", false},
		{"anonymous", "anonymous-00112233-4455-4677-8899-aabbccddeeff", "alice-session", "provider-1::alice", false},
		{"removed", "alice", "alice-session", "provider-1::removed", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := validate(ctx, socketiogateway.Identity{UserID: tc.user}, tc.session, &tc.model)
			if tc.allowed {
				if err != nil {
					t.Fatalf("owned personal model rejected: %v", err)
				}
				return
			}
			if err == nil {
				t.Fatalf("expected a rejection for %s", tc.name)
			}
			var rejected *modelcatalog.SelectionError
			// Anonymous sessions are rejected before ownership is consulted.
			if !errors.As(err, &rejected) && tc.name != "anonymous" {
				t.Fatalf("expected model rejection, got %v", err)
			}
		})
	}
}
