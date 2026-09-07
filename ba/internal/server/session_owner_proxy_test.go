package server

import (
	"bytes"
	"database/sql"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	_ "modernc.org/sqlite"
)

func newSessionRouteTestDB(t *testing.T) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = db.Close() })
	if _, err := db.Exec(`CREATE TABLE session_service_routes (
		session_id TEXT PRIMARY KEY,
		service_url TEXT NOT NULL
	)`); err != nil {
		t.Fatal(err)
	}
	return db
}

func TestSessionOwnerProxyRoutesRemoteRequestBeforeGoHandler(t *testing.T) {
	db := newSessionRouteTestDB(t)
	var gotBody []byte
	var gotPath, gotHost, gotAuth, gotRouteFrom string
	owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotBody, _ = io.ReadAll(r.Body)
		gotPath = r.URL.EscapedPath() + "?" + r.URL.RawQuery
		gotHost = r.Host
		gotAuth = r.Header.Get("Authorization")
		gotRouteFrom = r.Header.Get("X-Blade-Agent-Route-From")
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"owner":true}`))
	}))
	defer owner.Close()
	if _, err := db.Exec(`INSERT INTO session_service_routes(session_id, service_url) VALUES (?, ?)`, "remote-1", owner.URL); err != nil {
		t.Fatal(err)
	}
	proxy := &sessionOwnerProxy{db: db, driver: sessions.SQLite, currentURL: "http://local:8020"}
	localCalled := false
	next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		localCalled = true
		w.WriteHeader(http.StatusTeapot)
	})
	req := httptest.NewRequest(
		http.MethodPut,
		"/api/sessions/remote-1/files/report.txt?view=raw",
		bytes.NewReader([]byte("payload")),
	)
	req.Header.Set("Authorization", "Bearer test-token")
	response := httptest.NewRecorder()
	proxy.Handler(next).ServeHTTP(response, req)

	if response.Code != http.StatusOK || response.Body.String() != `{"owner":true}` {
		t.Fatalf("status=%d body=%q", response.Code, response.Body.String())
	}
	if localCalled {
		t.Fatal("remote request reached local handler")
	}
	if string(gotBody) != "payload" || gotPath != "/api/sessions/remote-1/files/report.txt?view=raw" {
		t.Fatalf("owner request body=%q path=%q", gotBody, gotPath)
	}
	if gotHost != strings.TrimPrefix(owner.URL, "http://") || gotAuth != "Bearer test-token" {
		t.Fatalf("owner headers host=%q auth=%q", gotHost, gotAuth)
	}
	if gotRouteFrom != "http://local:8020" {
		t.Fatalf("route-from=%q", gotRouteFrom)
	}
}

func TestSessionOwnerProxyEmitsOneGatewayCORSOriginAcrossHop(t *testing.T) {
	db := newSessionRouteTestDB(t)
	owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		// The owner service has its own gateway middleware. ReverseProxy must not
		// append these fields to the first hop's response headers.
		w.Header().Add("Access-Control-Allow-Origin", "https://owner.example")
		w.Header().Set("Access-Control-Allow-Credentials", "true")
		w.Header().Set("Access-Control-Allow-Methods", "GET, PUT")
		w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
		w.Header().Set("Vary", "Origin, Accept-Encoding")
		w.WriteHeader(http.StatusNoContent)
	}))
	defer owner.Close()
	if _, err := db.Exec(`INSERT INTO session_service_routes(session_id, service_url) VALUES (?, ?)`, "remote-cors", owner.URL); err != nil {
		t.Fatal(err)
	}
	proxy := &sessionOwnerProxy{db: db, driver: sessions.SQLite, currentURL: "http://local:8020"}
	request := httptest.NewRequest(http.MethodGet, "/api/sessions/remote-cors/history", nil)
	request.Header.Set("Origin", "https://client.example")
	response := httptest.NewRecorder()
	localCalled := false
	gatewayCORS(proxy.Handler(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		localCalled = true
	}))).ServeHTTP(response, request)
	if localCalled {
		t.Fatal("remote request reached local handler")
	}

	if response.Code != http.StatusNoContent {
		t.Fatalf("status=%d body=%q", response.Code, response.Body.String())
	}
	if values := response.Header().Values("Access-Control-Allow-Origin"); len(values) != 1 || values[0] != "https://client.example" {
		t.Fatalf("origin headers=%q", values)
	}
	if values := response.Header().Values("Access-Control-Allow-Credentials"); len(values) != 1 || values[0] != "true" {
		t.Fatalf("credentials headers=%q", values)
	}
	if got := response.Header().Get("Access-Control-Allow-Methods"); got != "GET, PUT" {
		t.Fatalf("methods=%q", got)
	}
	if got := response.Header().Get("Access-Control-Allow-Headers"); got != "Authorization, Content-Type" {
		t.Fatalf("headers=%q", got)
	}
	varyOriginCount := 0
	varyAcceptEncoding := false
	for _, value := range response.Header().Values("Vary") {
		for _, token := range strings.Split(value, ",") {
			switch strings.TrimSpace(token) {
			case "Origin":
				varyOriginCount++
			case "Accept-Encoding":
				varyAcceptEncoding = true
			}
		}
	}
	if varyOriginCount != 1 || !varyAcceptEncoding {
		t.Fatalf("vary headers=%q", response.Header().Values("Vary"))
	}
}

func TestSessionOwnerProxyKeepsLocalAndUnboundRequestsLocal(t *testing.T) {
	db := newSessionRouteTestDB(t)
	proxy := &sessionOwnerProxy{db: db, driver: sessions.SQLite, currentURL: "http://local:8020"}
	var calls int
	next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls++
		w.WriteHeader(http.StatusAccepted)
	})
	for _, path := range []string{
		"/api/sessions/unbound/files/a.txt",
		"/api/sessions/local/files/a.txt",
		"/api/browser-extension/sessions/unbound/send",
	} {
		t.Run(path, func(t *testing.T) {
			if path == "/api/sessions/local/files/a.txt" {
				if _, err := db.Exec(`INSERT INTO session_service_routes(session_id, service_url) VALUES (?, ?)`, "local", "http://local:8020/"); err != nil {
					t.Fatal(err)
				}
			}
			response := httptest.NewRecorder()
			proxy.Handler(next).ServeHTTP(response, httptest.NewRequest(http.MethodGet, path, nil))
			if response.Code != http.StatusAccepted {
				t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
			}
		})
	}
	if calls != 3 {
		t.Fatalf("local calls=%d want 3", calls)
	}
}

func TestSessionOwnerProxyAllowsMarkerAtCurrentOwner(t *testing.T) {
	db := newSessionRouteTestDB(t)
	if _, err := db.Exec(`INSERT INTO session_service_routes(session_id, service_url) VALUES (?, ?)`, "s1", "http://local:8020/"); err != nil {
		t.Fatal(err)
	}
	called := false
	next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		called = true
		w.WriteHeader(http.StatusAccepted)
	})
	req := httptest.NewRequest(http.MethodGet, "/api/sessions/s1/history", nil)
	req.Header.Set("X-Blade-Agent-Routed-Session", "s1")
	response := httptest.NewRecorder()
	(&sessionOwnerProxy{db: db, driver: sessions.SQLite, currentURL: "http://local:8020"}).Handler(next).ServeHTTP(response, req)
	if response.Code != http.StatusAccepted || !called {
		t.Fatalf("current-owner marker should execute locally: status=%d called=%v", response.Code, called)
	}
}

func TestSessionOwnerProxyFailsClosedOnMissingRouteTable(t *testing.T) {
	db := newSessionRouteTestDB(t)
	if _, err := db.Exec(`DROP TABLE session_service_routes`); err != nil {
		t.Fatal(err)
	}
	proxy := &sessionOwnerProxy{db: db, driver: sessions.SQLite, currentURL: "http://local:8020"}
	called := false
	next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		called = true
		w.WriteHeader(http.StatusAccepted)
	})
	response := httptest.NewRecorder()
	proxy.Handler(next).ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/sessions/s1/history", nil))
	if response.Code != http.StatusServiceUnavailable || called {
		t.Fatalf("missing routing table should fail closed: status=%d called=%v", response.Code, called)
	}

	broken, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	broken.SetMaxOpenConns(1)
	defer broken.Close()
	if _, err := broken.Exec(`CREATE TABLE session_service_routes (session_id TEXT PRIMARY KEY, service_url TEXT NOT NULL); INSERT INTO session_service_routes VALUES ('s1', 'http://127.0.0.1:1')`); err != nil {
		t.Fatal(err)
	}
	_ = broken.Close()
	response = httptest.NewRecorder()
	(&sessionOwnerProxy{db: broken, driver: sessions.SQLite, currentURL: "http://local:8020"}).Handler(next).ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/sessions/s1/history", nil))
	if response.Code != http.StatusServiceUnavailable {
		t.Fatalf("closed database should return 503, got %d", response.Code)
	}

}
