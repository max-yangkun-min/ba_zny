package server

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

// The handlers have their own contract tests; this one pins the step between
// them and nginx. Both user-settings path families have a collection spelling
// and a wildcard spelling whose locations overlap, and the cut-over depends on
// each request reaching the same handler Python used.
func TestUserSettingsRoutesDispatchThroughTheRouter(t *testing.T) {
	reached := func(name string) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(name + "|" + r.PathValue("bucket") + r.PathValue("key")))
		})
	}
	table := []route{
		{name: "user_preferences", path: userPreferencesPath,
			methods: []string{http.MethodGet}, handler: reached("preferences")},
		{name: "user_preference", path: userPreferencePath,
			methods: []string{http.MethodGet, http.MethodPut}, handler: reached("preference")},
		{name: "user_persistent_default", path: persistentDefaultPath,
			methods: []string{http.MethodGet, http.MethodPut}, handler: reached("persistent")},
		{name: "user_env_buckets", path: envBucketsPath, methods: []string{http.MethodGet},
			nginxMethods: []string{http.MethodGet, http.MethodPut, http.MethodDelete}, handler: reached("list")},
		{name: "user_env_bucket", path: envBucketPath,
			methods: []string{http.MethodGet, http.MethodPut, http.MethodDelete}, handler: reached("bucket")},
	}
	router := routerWithRoutesPolicy(table, nil, false)

	for name, tc := range map[string]struct {
		method, path string
		want         string
		wantCode     int
	}{
		"preferences batch": {http.MethodGet, "/api/user/preferences", "preferences|", http.StatusOK},
		"preference read":   {http.MethodGet, "/api/user/preferences/preferred_model", "preference|preferred_model", http.StatusOK},
		"preference write":  {http.MethodPut, "/api/user/preferences/ui.hide_todo", "preference|ui.hide_todo", http.StatusOK},
		// The key with a literal dot is a distinct route, not the generic
		// preference route: its value is normalized on both read and write.
		"persistent default read":  {http.MethodGet, persistentDefaultPath, "persistent|", http.StatusOK},
		"persistent default write": {http.MethodPut, persistentDefaultPath, "persistent|", http.StatusOK},
		"bucket list":              {http.MethodGet, "/api/user/env-buckets", "list|", http.StatusOK},
		"named bucket":             {http.MethodPut, "/api/user/env-buckets/global", "bucket|global", http.StatusOK},
		// A skill id may contain a slash, so the bucket name is a catch-all.
		"nested bucket name": {http.MethodGet, "/api/user/env-buckets/org/skill", "bucket|org/skill", http.StatusOK},
		// Python routes the trailing-slash spelling to its {bucket:path} route
		// with an empty name; the collection route carries the write methods in
		// nginx so these two do not fall through to the removed Python handler.
		"empty bucket name write":  {http.MethodPut, "/api/user/env-buckets/", "bucket|", http.StatusOK},
		"empty bucket name delete": {http.MethodDelete, "/api/user/env-buckets/", "bucket|", http.StatusOK},
	} {
		t.Run(name, func(t *testing.T) {
			response := httptest.NewRecorder()
			path := tc.path
			if path == persistentDefaultPath {
				path = "/api/users/me/preferences/sandbox.persistent_default"
			}
			router.ServeHTTP(response, httptest.NewRequest(tc.method, path, nil))
			if response.Code != tc.wantCode || response.Body.String() != tc.want {
				t.Fatalf("%s %s -> %d %q, want %d %q",
					tc.method, path, response.Code, response.Body.String(), tc.wantCode, tc.want)
			}
		})
	}
}

// The generated nginx location for the persistent-default route contains a
// literal dot. It has to be escaped, or the location would also match
// /api/users/me/preferences/sandboxXpersistent_default.
func TestPersistentDefaultLocationEscapesItsDot(t *testing.T) {
	location, err := nginxLocation(persistentDefaultPath)
	if err != nil {
		t.Fatal(err)
	}
	if want := `location ~ ^/api/users/me/preferences/sandbox\.persistent_default/?$`; location != want {
		t.Fatalf("location = %q, want %q", location, want)
	}
}

// A literal segment is quoted, but a segment that looks like a pattern is still
// refused: it means the author wrote a regex where a path was expected.
func TestRouteSegmentsStillRejectPatterns(t *testing.T) {
	for _, pattern := range []string{"/api/user/pre*fs", "/api/user/(prefs)", "/api/user/prefs$"} {
		if _, err := nginxLocation(pattern); err == nil {
			t.Fatalf("%q was accepted as a literal path", pattern)
		}
	}
}
