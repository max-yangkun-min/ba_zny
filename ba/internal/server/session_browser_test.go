package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/authtest"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type browserFixture struct {
	handler *sessionBrowser
	server  *httptest.Server
	db      *sql.DB
}

func newBrowserFixture(t *testing.T, upstream http.HandlerFunc) *browserFixture {
	t.Helper()
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { db.Close() })
	if _, err = db.Exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY,user_id TEXT,shared BOOLEAN);INSERT INTO sessions VALUES('owned','alice',true)`); err != nil {
		t.Fatal(err)
	}
	who := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		token := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		if token == "" {
			token = r.URL.Query().Get("token")
		}
		switch token {
		case "owner":
			io.WriteString(w, `{"user_id":"alice"}`)
		case "other":
			io.WriteString(w, `{"user_id":"bob"}`)
		default:
			http.Error(w, "unauthorized", 401)
		}
	}))
	t.Cleanup(who.Close)
	client, _ := authtest.NewClient(who.URL, who.Client())
	target := httptest.NewServer(upstream)
	t.Cleanup(target.Close)
	h := newSessionBrowser()
	h.resolve = func(context.Context, string) (browserTarget, error) {
		return browserTarget{target.URL, http.Header{"Authorization": {"Bearer bss-secret"}, "X-Browserd-Token": {"browser-secret"}, "X-Blade-Browser-Home": {"reset"}}}, nil
	}
	h.heal = func(context.Context, serverapi.Lookup) (serverapi.BrowserHealResult, error) {
		t.Error("unexpected Python recovery")
		return serverapi.BrowserHealResult{}, nil
	}
	table := cloneRoutes(routes)
	for i := range table {
		if strings.HasPrefix(table[i].path, browserPath) {
			if strings.HasSuffix(table[i].path, "stream") {
				table[i].handler = auth.RequireOwnedSessionWithQueryToken(client, db, h)
			} else {
				table[i].handler = auth.RequireOwnedSession(client, db, h)
			}
		}
	}
	server := httptest.NewServer(routerWithRoutes(table, nil))
	t.Cleanup(server.Close)
	return &browserFixture{h, server, db}
}
func (f *browserFixture) request(t *testing.T, method, path, token, body string) (int, http.Header, string) {
	t.Helper()
	req, _ := http.NewRequest(method, f.server.URL+path, strings.NewReader(body))
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	req.Header.Set("Cookie", "platform-cookie=private")
	req.Header.Set("X-Browserd-Token", "spoof")
	response, err := f.server.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	data, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	return response.StatusCode, response.Header, string(data)
}
func TestBrowserHTTPPreservesBusinessPathsAndStripsPlatformIdentity(t *testing.T) {
	var calls atomic.Int32
	var wantMethod, wantPath, wantController, wantBody string
	f := newBrowserFixture(t, func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Method != wantMethod || r.URL.Path != wantPath {
			t.Errorf("target %s %s", r.Method, r.URL)
		}
		q := r.URL.Query()
		if wantPath == "/health" {
			if len(q) != 0 {
				t.Errorf("health query %v", q)
			}
		} else if len(q["session"]) != 1 || q.Get("session") != "owned" {
			t.Errorf("untrusted session: %v", q)
		}
		if q.Get("controller") != wantController {
			t.Errorf("controller %q", q.Get("controller"))
		}
		data, _ := io.ReadAll(r.Body)
		if string(data) != wantBody {
			t.Errorf("body %q", data)
		}
		if r.Header.Get("Authorization") != "Bearer bss-secret" || r.Header.Get("X-Browserd-Token") != "browser-secret" || r.Header.Get("X-Blade-Browser-Home") != "reset" || r.Header.Get("Cookie") != "" {
			t.Error("platform identity leaked or trusted headers lost")
		}
		w.Header().Set("Content-Type", "application/custom+json")
		w.Header().Set("Set-Cookie", "upstream=must-not-forward")
		io.WriteString(w, `{"data":"ok"}`)
	})
	for _, tc := range []struct{ method, suffix, path, controller, body string }{
		{"GET", "health?ensure=1&token=bad&session=bad", "/health", "", ""},
		{"GET", "tabs?session=bad", "/tabs", "", ""},
		{"POST", "tabs?session=bad", "/tabs", "", `{"url":"https://example.test"}`},
		{"DELETE", "tabs/tab-1", "/tabs/tab-1", "", ""},
		{"POST", "tabs/tab-1/navigate", "/tabs/tab-1/navigate", "", `{"url":"https://example.test/中文"}`},
		{"POST", "manual-control/start?controller=old&controller=窗口%20%26%20one&session=bad", "/manual-control/start", "窗口 & one", ""},
		{"POST", "manual-control/stop", "/manual-control/stop", "", ""},
	} {
		wantMethod, wantPath, wantController, wantBody = tc.method, tc.path, tc.controller, tc.body
		status, headers, body := f.request(t, tc.method, "/api/sessions/owned/browser/"+tc.suffix, "owner", tc.body)
		if status != 200 || body != `{"data":"ok"}` || headers.Get("Content-Type") != "application/custom+json" || headers.Get("Cache-Control") != "no-store" || headers.Get("Set-Cookie") != "" {
			t.Fatalf("response %d %v %s", status, headers, body)
		}
	}
	before := calls.Load()
	for _, tc := range []struct {
		path, token string
		status      int
	}{
		{"owned/browser/tabs/tab-1/unsafe", "owner", 404}, {"owned/browser/manual-control/unsafe", "owner", 404},
	} {
		if code, _, body := f.request(t, "POST", "/api/sessions/"+tc.path, tc.token, ""); code != tc.status {
			t.Fatalf("%s: %d %s", tc.path, code, body)
		}
	}
	// Auth checks use the actual supported GET route rather than method fallback.
	for _, tc := range []struct {
		sid, token string
		status     int
	}{{"owned", "other", 403}, {"missing", "owner", 404}, {"owned", "", 401}} {
		if code, _, body := f.request(t, "GET", "/api/sessions/"+tc.sid+"/browser/health", tc.token, ""); code != tc.status {
			t.Fatalf("auth %d %s", code, body)
		}
	}
	if calls.Load() != before {
		t.Fatal("rejected request reached BSS")
	}
}
func TestBrowserHTTPRecoveryMatrix(t *testing.T) {
	for _, tc := range []struct {
		name, method, path, body               string
		dormant, healed, timedOut, unavailable bool
		status, upstream, heals                int
	}{
		{name: "health-stays-dormant", method: "GET", path: "health", dormant: true, status: 410},
		{name: "tabs-heal", method: "GET", path: "tabs", dormant: true, healed: true, status: 200, upstream: 1, heals: 1},
		{name: "tabs-heal-failed", method: "GET", path: "tabs", dormant: true, status: 410, heals: 1},
		{name: "tabs-heal-timeout", method: "GET", path: "tabs", dormant: true, timedOut: true, status: 503, heals: 1},
		{name: "mutation-stays-dormant", method: "POST", path: "tabs", dormant: true, status: 410},
		{name: "token-heal", method: "POST", path: "tabs", body: "forbidden\n", healed: true, status: 200, upstream: 2, heals: 1},
		{name: "token-heal-failed", method: "GET", path: "health", body: "forbidden\n", status: 403, upstream: 1, heals: 1},
		{name: "token-heal-timeout", method: "GET", path: "health", body: "forbidden\n", timedOut: true, status: 503, upstream: 1, heals: 1},
		{name: "business-rejection", method: "GET", path: "tabs", body: `{"error":{"message":"other session"}}`, status: 403, upstream: 1},
		{name: "query-unavailable", method: "GET", path: "health", unavailable: true, status: 503},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls, heals atomic.Int32
			f := newBrowserFixture(t, func(w http.ResponseWriter, r *http.Request) {
				n := calls.Add(1)
				data, _ := io.ReadAll(r.Body)
				if tc.method == "POST" && string(data) != `{"url":"url"}` {
					t.Errorf("replayed body %q", data)
				}
				if tc.body != "" && n == 1 {
					w.WriteHeader(403)
					io.WriteString(w, tc.body)
				} else {
					io.WriteString(w, `{"data":[]}`)
				}
			})
			resolve := f.handler.resolve
			f.handler.resolve = func(ctx context.Context, user string) (browserTarget, error) {
				if tc.unavailable {
					return browserTarget{}, errors.New("lookup down")
				}
				if tc.dormant && heals.Load() == 0 {
					return browserTarget{}, &browserProbeError{410, "浏览器已休眠"}
				}
				return resolve(ctx, user)
			}
			f.handler.heal = func(_ context.Context, lookup serverapi.Lookup) (serverapi.BrowserHealResult, error) {
				heals.Add(1)
				if lookup.SessionID != "owned" || lookup.UserID != "alice" {
					t.Errorf("wrong recovery owner %+v", lookup)
				}
				return serverapi.BrowserHealResult{Healed: tc.healed, TimedOut: tc.timedOut}, nil
			}
			status, headers, body := f.request(t, tc.method, "/api/sessions/owned/browser/"+tc.path, "owner", `{"url":"url"}`)
			if status != tc.status || calls.Load() != int32(tc.upstream) || heals.Load() != int32(tc.heals) || headers.Get("Cache-Control") != "no-store" {
				t.Fatalf("status=%d BSS=%d heal=%d body=%s", status, calls.Load(), heals.Load(), body)
			}
			if tc.timedOut && !strings.Contains(body, browserHealPending) {
				t.Fatalf("lost retry signal %s", body)
			}
		})
	}
}
func TestBrowserHealCallsOnlyAuthenticatedPythonRecovery(t *testing.T) {
	worker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/internal/runner/browser-heal" || r.Header.Get("Authorization") != "Bearer "+strings.Repeat("00", 32) {
			t.Errorf("recovery transport %s %v", r.URL, r.Header)
		}
		var input map[string]any
		json.NewDecoder(r.Body).Decode(&input)
		if input["session_id"] != "owned" || input["user_id"] != "alice" || len(input) != 2 {
			t.Errorf("recovery input %v", input)
		}
		io.WriteString(w, `{"healed":false,"timed_out":true}`)
	}))
	defer worker.Close()
	client, _ := serverapi.NewPool([]string{worker.URL}, make([]byte, 32))
	result, err := client.BrowserHeal(context.Background(), serverapi.Lookup{SessionID: "owned", UserID: "alice"})
	if err != nil || !result.TimedOut || result.Healed {
		t.Fatalf("recovery result %+v %v", result, err)
	}
}
