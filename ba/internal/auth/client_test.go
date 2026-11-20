package auth_test

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/authtest"
	_ "modernc.org/sqlite"
)

func TestRequireReadableSessionAllowsNullableOwnerWhenShared(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"user_id":"reader"}`))
	}))
	defer upstream.Close()
	client, _ := authtest.NewClient(upstream.URL, upstream.Client())
	database, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	if _, err = database.Exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, user_id TEXT, shared BOOLEAN); INSERT INTO sessions VALUES ('s1', NULL, 1)`); err != nil {
		t.Fatal(err)
	}
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) })
	r := httptest.NewRequest("GET", "/?session_id=s1", nil)
	w := httptest.NewRecorder()
	auth.RequireReadableSession(client, database, next).ServeHTTP(w, r)
	if w.Code != http.StatusNoContent {
		t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
	}
}

func TestRequireSessionAppliesCORSOnLocalACLFailureAndSuccess(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(`{"user_id":"owner"}`)) }))
	defer upstream.Close()
	client, _ := authtest.NewClient(upstream.URL, upstream.Client())
	database, _ := sql.Open("sqlite", ":memory:")
	defer database.Close()
	_, _ = database.Exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, user_id TEXT, shared BOOLEAN); CREATE TABLE agent_board_project(id INTEGER PRIMARY KEY, user_id TEXT); CREATE TABLE agent_board_session(project_id INTEGER, session_id TEXT); CREATE TABLE agent_board_project_member(project_id INTEGER, user_id TEXT); INSERT INTO sessions VALUES ('s1', 'other', 0)`)
	for _, want := range []int{http.StatusForbidden, http.StatusNoContent} {
		if want == http.StatusNoContent {
			_, _ = database.Exec(`UPDATE sessions SET user_id='owner' WHERE id='s1'`)
		}
		r := httptest.NewRequest("GET", "/?session_id=s1", nil)
		r.Header.Set("Origin", "https://app.example")
		w := httptest.NewRecorder()
		auth.RequireReadableSession(client, database, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) })).ServeHTTP(w, r)
		if w.Code != want || w.Header().Get("Access-Control-Allow-Origin") != "https://app.example" || w.Header().Get("Access-Control-Allow-Credentials") != "true" {
			t.Fatalf("want=%d got=%d headers=%v", want, w.Code, w.Header())
		}
		if want == http.StatusForbidden {
			assertJSONDetail(t, w, "Access denied")
		}
	}
}

func TestRequireSessionWritesFastAPIErrorEnvelope(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") == "Bearer expired" {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"detail":"token expired"}`))
			return
		}
		_, _ = w.Write([]byte(`{"user_id":"reader"}`))
	}))
	defer upstream.Close()
	client, _ := authtest.NewClient(upstream.URL, upstream.Client())

	database, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	if _, err = database.Exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, user_id TEXT, shared BOOLEAN); CREATE TABLE agent_board_project(id INTEGER PRIMARY KEY, user_id TEXT); CREATE TABLE agent_board_session(project_id INTEGER, session_id TEXT); CREATE TABLE agent_board_project_member(project_id INTEGER, user_id TEXT); INSERT INTO sessions VALUES ('private', 'owner', 0)`); err != nil {
		t.Fatal(err)
	}

	tests := []struct {
		name       string
		path       string
		setup      func(*http.Request)
		wantStatus int
		wantDetail string
	}{
		{
			name:       "upstream unauthorized",
			path:       "/api/sessions/private/messages",
			setup:      func(r *http.Request) { r.Header.Set("Authorization", "Bearer expired") },
			wantStatus: http.StatusUnauthorized,
			wantDetail: "token expired",
		},
		{
			name:       "missing session",
			path:       "/api/sessions/missing/messages",
			wantStatus: http.StatusNotFound,
			wantDetail: "Not Found",
		},
		{
			name:       "forbidden session",
			path:       "/api/sessions/private/messages",
			wantStatus: http.StatusForbidden,
			wantDetail: "Access denied",
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodGet, tc.path, nil)
			if tc.setup != nil {
				tc.setup(r)
			} else {
				r.Header.Set("Authorization", "Bearer reader")
			}
			w := httptest.NewRecorder()
			auth.RequireReadableSession(client, database, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })).ServeHTTP(w, r)
			if w.Code != tc.wantStatus {
				t.Fatalf("status=%d want=%d body=%s", w.Code, tc.wantStatus, w.Body.String())
			}
			assertJSONDetail(t, w, tc.wantDetail)
		})
	}
}

func TestRequireSessionMapsDatabaseFailureToJSON(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"user_id":"reader"}`))
	}))
	defer upstream.Close()
	client, _ := authtest.NewClient(upstream.URL, upstream.Client())
	database, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	if err := database.Close(); err != nil {
		t.Fatal(err)
	}
	w := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodGet, "/api/sessions/s1/messages", nil)
	auth.RequireReadableSession(client, database, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { t.Fatal("next handler was called") })).ServeHTTP(w, r)
	if w.Code != http.StatusInternalServerError {
		t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
	}
	assertJSONDetail(t, w, "Internal Server Error")
}

func assertJSONDetail(t *testing.T, response *httptest.ResponseRecorder, want string) {
	t.Helper()
	if !strings.HasPrefix(response.Header().Get("Content-Type"), "application/json") {
		t.Fatalf("content type=%q body=%s", response.Header().Get("Content-Type"), response.Body.String())
	}
	var payload struct {
		Detail string `json:"detail"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &payload); err != nil {
		t.Fatalf("invalid JSON body=%q: %v", response.Body.String(), err)
	}
	if payload.Detail != want {
		t.Fatalf("detail=%q want=%q body=%s", payload.Detail, want, response.Body.String())
	}
}

func TestRequireReadableSessionAllowsPrivateOwnerWithoutProject(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(`{"user_id":"owner"}`)) }))
	defer upstream.Close()
	client, _ := authtest.NewClient(upstream.URL, upstream.Client())
	database, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	if _, err = database.Exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, user_id TEXT, shared BOOLEAN); INSERT INTO sessions VALUES ('s1', 'owner', 0)`); err != nil {
		t.Fatal(err)
	}
	w := httptest.NewRecorder()
	r := httptest.NewRequest("GET", "/?session_id=s1", nil)
	auth.RequireReadableSession(client, database, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) })).ServeHTTP(w, r)
	if w.Code != http.StatusNoContent {
		t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
	}
}

func TestRequireReadableSessionAuthorizesPathSessionNotQuerySession(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"user_id":"owner"}`))
	}))
	defer upstream.Close()
	client, _ := authtest.NewClient(upstream.URL, upstream.Client())
	database, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	if _, err = database.Exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, user_id TEXT, shared BOOLEAN); CREATE TABLE agent_board_project(id INTEGER PRIMARY KEY, user_id TEXT); CREATE TABLE agent_board_session(project_id INTEGER, session_id TEXT); CREATE TABLE agent_board_project_member(project_id INTEGER, user_id TEXT); INSERT INTO sessions VALUES ('victim', 'different-user', 0); INSERT INTO sessions VALUES ('owned', 'owner', 0)`); err != nil {
		t.Fatal(err)
	}
	called := false
	next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		called = true
		w.WriteHeader(http.StatusNoContent)
	})
	request := httptest.NewRequest(http.MethodGet, "/api/sessions/victim/messages?session_id=owned", nil)
	w := httptest.NewRecorder()
	auth.RequireReadableSession(client, database, next).ServeHTTP(w, request)
	if called || w.Code != http.StatusForbidden {
		t.Fatalf("query session bypassed path ACL: called=%v status=%d body=%s", called, w.Code, w.Body.String())
	}
}

func TestRequireSessionForwardsCookieClearingHeader(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Add("Set-Cookie", "session=; Max-Age=0")
		w.Header().Set("Access-Control-Allow-Origin", "https://app.example")
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"detail":"expired"}`))
	}))
	defer srv.Close()
	client, _ := authtest.NewClient(srv.URL, srv.Client())
	database, _ := sql.Open("sqlite", ":memory:")
	defer database.Close()
	w := httptest.NewRecorder()
	r := httptest.NewRequest("GET", "/?session_id=s1", nil)
	auth.RequireReadableSession(client, database, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {})).ServeHTTP(w, r)
	if w.Code != http.StatusUnauthorized || len(w.Header().Values("Access-Control-Allow-Origin")) != 1 || w.Header().Get("Set-Cookie") != "session=; Max-Age=0" || w.Header().Get("Access-Control-Allow-Origin") != "https://app.example" || w.Header().Get("Content-Type") != "application/json" || w.Body.String() != "{\"detail\":\"expired\"}\n" {
		t.Fatalf("status=%d cookie=%q cors=%q body=%q", w.Code, w.Header().Get("Set-Cookie"), w.Header().Get("Access-Control-Allow-Origin"), w.Body.String())
	}
}

func TestRequireAuthenticatedReturnsJSONAuthError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"detail":"license invalid"}`))
	}))
	defer srv.Close()
	client, _ := authtest.NewClient(srv.URL, srv.Client())
	request := httptest.NewRequest(http.MethodGet, "/", nil)
	response := httptest.NewRecorder()
	auth.RequireAuthenticated(client, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Fatal("authenticated handler called")
	})).ServeHTTP(response, request)
	if response.Code != http.StatusForbidden || response.Header().Get("Content-Type") != "application/json" || response.Body.String() != "{\"detail\":\"license invalid\"}\n" {
		t.Fatalf("status=%d content-type=%q body=%q", response.Code, response.Header().Get("Content-Type"), response.Body.String())
	}
}
