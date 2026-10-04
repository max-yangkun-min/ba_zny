package server

import (
	"database/sql"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/pycompat"
	_ "modernc.org/sqlite"
)

func extraInfoFixture(t *testing.T) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, shared INTEGER); CREATE TABLE session_extra_info (session_id TEXT PRIMARY KEY, extra_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL); CREATE TABLE session_extra_task_index (task_id TEXT NOT NULL, session_id TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(task_id,session_id)); INSERT INTO sessions VALUES ('s1','u1',0),('s2','u2',1)`)
	if err != nil {
		db.Close()
		t.Fatal(err)
	}
	return db
}

func extraAuthClient(t *testing.T, userID string) *auth.Client {
	t.Helper()
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"user_id":"` + userID + `"}`))
	}))
	t.Cleanup(upstream.Close)
	client, err := auth.NewClient(upstream.URL, upstream.Client(), time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	return client
}

func TestSessionExtraInfoHandlerPreservesBodyAndAccessRules(t *testing.T) {
	db := extraInfoFixture(t)
	defer db.Close()
	h := NewSessionExtraInfoHandler(db, "sqlite", extraAuthClient(t, "u1"))
	request := httptest.NewRequest(http.MethodPost, "/api/sessions/s1/upset_extra_info", strings.NewReader(`{"extra":{"count":9007199254740993,"task_id":"t1"}}`))
	request.Header.Set("Content-Type", "application/json")
	response := httptest.NewRecorder()
	h.ServeHTTP(response, request)
	if response.Code != http.StatusOK || !strings.Contains(response.Body.String(), `9007199254740993`) {
		t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
	}
	get := httptest.NewRequest(http.MethodGet, "/api/sessions/s1/extra_info", nil)
	getResponse := httptest.NewRecorder()
	h.ServeHTTP(getResponse, get)
	if getResponse.Code != http.StatusOK || !strings.Contains(getResponse.Body.String(), `"session_id":"s1"`) {
		t.Fatalf("get status=%d body=%s", getResponse.Code, getResponse.Body.String())
	}
	other := httptest.NewRequest(http.MethodGet, "/api/sessions/s2/extra_info", nil)
	otherResponse := httptest.NewRecorder()
	h.ServeHTTP(otherResponse, other)
	if otherResponse.Code != http.StatusOK {
		t.Fatalf("shared session status=%d body=%s", otherResponse.Code, otherResponse.Body.String())
	}
	// Extra-info keeps the Python endpoint's owner/shared ACL and must not
	// inherit the broader project-member access used by other session APIs.
	if _, err := db.Exec(`UPDATE sessions SET shared=0 WHERE id='s2'; CREATE TABLE agent_board_project_member (project_id INTEGER, user_id TEXT);`); err != nil {
		t.Fatal(err)
	}
	member := httptest.NewRequest(http.MethodGet, "/api/sessions/s2/extra_info", nil)
	memberResponse := httptest.NewRecorder()
	h.ServeHTTP(memberResponse, member)
	if memberResponse.Code != http.StatusForbidden {
		t.Fatalf("private non-owner status=%d body=%s", memberResponse.Code, memberResponse.Body.String())
	}
}

func TestSessionExtraInfoTimeUsesPythonIsoformatTimespec(t *testing.T) {
	for _, test := range []struct {
		input string
		want  string
	}{
		{input: "2026-01-01T00:00:00Z", want: "2026-01-01T00:00:00+00:00"},
		{input: "2026-01-01T00:00:00.123456Z", want: "2026-01-01T00:00:00.123456+00:00"},
		{input: "2026-01-01T00:00:00.000000001Z", want: "2026-01-01T00:00:00+00:00"},
	} {
		t.Run(test.input, func(t *testing.T) {
			parsed, err := time.Parse(time.RFC3339Nano, test.input)
			if err != nil {
				t.Fatal(err)
			}
			if got := pycompat.ISOFormat(parsed); got != test.want {
				t.Fatalf("pycompat.ISOFormat(%q)=%q want %q", test.input, got, test.want)
			}
		})
	}
}

func TestSessionExtraInfoPreservesUnicodeAndHTMLCharacters(t *testing.T) {
	value, err := decodeExtraBody([]byte(`{"text":"<>& 中文"}`))
	if err != nil {
		t.Fatal(err)
	}
	if string(value) != `{"text":"<>& 中文"}` {
		t.Fatalf("canonical body=%s", value)
	}
}

func TestSessionExtraInfoRejectsInvalidUTF8(t *testing.T) {
	if _, err := decodeExtraBody([]byte{'{', '"', 'x', '"', ':', '"', 0xff, '"', '}'}); err == nil {
		t.Fatal("invalid UTF-8 accepted")
	}
}

func TestSessionExtraInfoByTaskSkipsPrivateRowsAndReturnsNullWhenMissing(t *testing.T) {
	db := extraInfoFixture(t)
	defer db.Close()
	_, err := db.Exec(`UPDATE sessions SET shared=0 WHERE id='s2'; INSERT INTO session_extra_info VALUES ('s1','{"task_id":"t"}','2026-01-01T00:00:00.000000+00:00','2026-01-01T00:00:01.000000+00:00'),('s2','{"task_id":"t"}','2026-01-01T00:00:00.000000+00:00','2026-01-01T00:00:02.000000+00:00'); INSERT INTO session_extra_task_index VALUES ('t','s1','2026-01-01T00:00:00.000000+00:00','2026-01-01T00:00:01.000000+00:00'),('t','s2','2026-01-01T00:00:00.000000+00:00','2026-01-01T00:00:02.000000+00:00')`)
	if err != nil {
		t.Fatal(err)
	}
	h := NewSessionExtraInfoHandler(db, "sqlite", extraAuthClient(t, "u1"))
	request := httptest.NewRequest(http.MethodGet, "/api/sessions/extra_info/by_task/t", nil)
	response := httptest.NewRecorder()
	h.ServeHTTP(response, request)
	if response.Code != http.StatusOK || !strings.Contains(response.Body.String(), `"session_id":"s1"`) {
		t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
	}
	missing := httptest.NewRequest(http.MethodGet, "/api/sessions/extra_info/by_task/nope", nil)
	missingResponse := httptest.NewRecorder()
	h.ServeHTTP(missingResponse, missing)
	if missingResponse.Code != http.StatusOK || !strings.Contains(missingResponse.Body.String(), `"session_id":null`) {
		t.Fatalf("missing status=%d body=%s", missingResponse.Code, missingResponse.Body.String())
	}
}

func TestRouteMatchAndNginxLocationSupportVariables(t *testing.T) {
	values, ok := routeMatch("/api/sessions/{session_id}/extra_info", "/api/sessions/a/extra_info")
	if !ok || values["session_id"] != "a" {
		t.Fatalf("values=%v ok=%v", values, ok)
	}
	location, err := nginxLocation("/api/sessions/{session_id}/extra_info")
	if err != nil || location != `location ~ ^/api/sessions/[^/]+/extra_info/?$` {
		t.Fatalf("location=%q err=%v", location, err)
	}
}
