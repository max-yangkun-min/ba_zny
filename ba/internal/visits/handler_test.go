package visits

import (
	"encoding/json"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// recordedSnapshot decodes the statistics body of a handler response.
type recordedSnapshot struct {
	Date     string `json:"date"`
	Timezone string `json:"timezone"`
	TodayUV  int64  `json:"today_uv"`
	TodayPV  int64  `json:"today_pv"`
	TotalPV  int64  `json:"total_pv"`
	AsOf     string `json:"as_of"`
}

func decodeSnapshot(t *testing.T, recorder *httptest.ResponseRecorder) recordedSnapshot {
	t.Helper()
	var snapshot recordedSnapshot
	if err := json.NewDecoder(recorder.Body).Decode(&snapshot); err != nil {
		t.Fatalf("decode snapshot: %v", err)
	}
	return snapshot
}

func discardLogger() *log.Logger {
	return log.New(io.Discard, "", 0)
}

// waitFor polls a condition with a bounded deadline instead of sleeping for a
// fixed duration: the aggregation worker is asynchronous.
func waitFor(t *testing.T, what string, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if condition() {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

func TestGatewaySetsTheAnonymousCookieOnceAndDoesNotNeedLogin(t *testing.T) {
	service, err := Open(Options{Workspace: t.TempDir(), Logger: discardLogger()})
	if err != nil {
		t.Fatalf("open service: %v", err)
	}
	defer service.Close()
	next := http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("the statistics endpoint must not be delegated")
	})
	gateway := Gateway(service, next)

	// No login cookie at all, and the request carries an unrelated, expired one:
	// the endpoint must not look at it.
	first := httptest.NewRequest(http.MethodPost, Path, nil)
	first.Header.Set("Cookie", "session=expired-unrelated-value")
	recorder := httptest.NewRecorder()
	gateway.ServeHTTP(recorder, first)
	if recorder.Code != http.StatusAccepted {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	if cache := recorder.Header().Get("Cache-Control"); cache != "no-store" {
		t.Fatalf("Cache-Control=%q, want no-store", cache)
	}
	cookies := recorder.Result().Cookies()
	if len(cookies) != 1 {
		t.Fatalf("cookies=%v, want exactly one visitor cookie", cookies)
	}
	visitor := cookies[0]
	if visitor.Name != VisitorCookieName || !validVisitorID(visitor.Value) {
		t.Fatalf("unexpected visitor cookie %q=%q", visitor.Name, visitor.Value)
	}
	if !visitor.HttpOnly || visitor.SameSite != http.SameSiteLaxMode || visitor.Path != Path {
		t.Fatalf("unexpected cookie attributes: %+v", visitor)
	}
	if visitor.MaxAge != cookieMaxAge || visitor.Secure {
		t.Fatalf("unexpected cookie lifetime or secure flag: %+v", visitor)
	}

	// The same cookie is reused: a returning visitor must not be handed a new
	// identity, or every page view would count as a new visitor.
	second := httptest.NewRequest(http.MethodPost, Path, nil)
	second.AddCookie(visitor)
	recorder = httptest.NewRecorder()
	gateway.ServeHTTP(recorder, second)
	if recorder.Code != http.StatusAccepted {
		t.Fatalf("status=%d", recorder.Code)
	}
	if value := recorder.Header().Get("Set-Cookie"); value != "" {
		t.Fatalf("an existing visitor cookie must not be replaced: %q", value)
	}

	waitFor(t, "two views by one visitor", func() bool {
		snapshot := service.Snapshot(time.Now())
		return snapshot.TodayUV == 1 && snapshot.TodayPV == 2
	})
}

func TestGatewayRegeneratesAMalformedVisitorCookie(t *testing.T) {
	service, err := Open(Options{Workspace: t.TempDir(), Logger: discardLogger()})
	if err != nil {
		t.Fatalf("open service: %v", err)
	}
	defer service.Close()
	gateway := Gateway(service, http.NotFoundHandler())

	for name, value := range map[string]string{
		"empty":      "",
		"too short":  "abc",
		"not hex":    strings.Repeat("g", visitorIDHexLen),
		"uppercase":  strings.Repeat("A", visitorIDHexLen),
		"over long":  strings.Repeat("a", visitorIDHexLen+1),
		"with space": strings.Repeat("a", visitorIDHexLen-1) + " ",
	} {
		request := httptest.NewRequest(http.MethodPost, Path, nil)
		request.AddCookie(&http.Cookie{Name: VisitorCookieName, Value: value})
		recorder := httptest.NewRecorder()
		gateway.ServeHTTP(recorder, request)
		if recorder.Code != http.StatusAccepted {
			t.Fatalf("%s: status=%d", name, recorder.Code)
		}
		cookies := recorder.Result().Cookies()
		if len(cookies) != 1 || !validVisitorID(cookies[0].Value) {
			t.Fatalf("%s: a malformed visitor cookie must be replaced, got %v", name, cookies)
		}
		if cookies[0].Value == value {
			t.Fatalf("%s: the malformed value was kept", name)
		}
	}
}

func TestGatewayReadsTheSnapshotWithoutCountingOrSettingACookie(t *testing.T) {
	service, err := Open(Options{Workspace: t.TempDir(), Logger: discardLogger()})
	if err != nil {
		t.Fatalf("open service: %v", err)
	}
	defer service.Close()
	gateway := Gateway(service, http.NotFoundHandler())

	post := httptest.NewRecorder()
	gateway.ServeHTTP(post, httptest.NewRequest(http.MethodPost, Path, nil))
	if post.Code != http.StatusAccepted {
		t.Fatalf("status=%d", post.Code)
	}
	waitFor(t, "the first view", func() bool {
		return service.Snapshot(time.Now()).TodayPV == 1
	})

	for i := 0; i < 3; i++ {
		recorder := httptest.NewRecorder()
		gateway.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, Path, nil))
		if recorder.Code != http.StatusOK {
			t.Fatalf("status=%d", recorder.Code)
		}
		if value := recorder.Header().Get("Set-Cookie"); value != "" {
			t.Fatalf("a read must not set a cookie: %q", value)
		}
		if cache := recorder.Header().Get("Cache-Control"); cache != "no-store" {
			t.Fatalf("Cache-Control=%q, want no-store", cache)
		}
		snapshot := decodeSnapshot(t, recorder)
		if snapshot.TodayPV != 1 || snapshot.TotalPV != 1 || snapshot.TodayUV != 1 {
			t.Fatalf("a read must not count: %+v", snapshot)
		}
		if snapshot.Timezone != Timezone || snapshot.AsOf == "" {
			t.Fatalf("the snapshot must report the reporting zone and its timestamp: %+v", snapshot)
		}
	}
}

func TestGatewayRejectsUnsupportedMethods(t *testing.T) {
	service, err := Open(Options{Workspace: t.TempDir(), Logger: discardLogger()})
	if err != nil {
		t.Fatalf("open service: %v", err)
	}
	defer service.Close()
	next := http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("an unsupported method must not be delegated")
	})
	gateway := Gateway(service, next)

	for _, method := range []string{http.MethodPut, http.MethodPatch, http.MethodDelete, http.MethodHead, http.MethodOptions} {
		recorder := httptest.NewRecorder()
		gateway.ServeHTTP(recorder, httptest.NewRequest(method, Path, nil))
		if recorder.Code != http.StatusMethodNotAllowed {
			t.Fatalf("%s: status=%d, want 405", method, recorder.Code)
		}
		if allow := recorder.Header().Get("Allow"); allow != "GET, POST" {
			t.Fatalf("%s: Allow=%q, want \"GET, POST\"", method, allow)
		}
		if cache := recorder.Header().Get("Cache-Control"); cache != "no-store" {
			t.Fatalf("%s: Cache-Control=%q, want no-store", method, cache)
		}
	}
}

func TestGatewayDelegatesEveryOtherPath(t *testing.T) {
	service, err := Open(Options{Workspace: t.TempDir(), Logger: discardLogger()})
	if err != nil {
		t.Fatalf("open service: %v", err)
	}
	defer service.Close()

	var delegated []string
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		delegated = append(delegated, r.URL.Path)
		w.WriteHeader(http.StatusNoContent)
	})
	gateway := Gateway(service, next)

	for _, path := range []string{"/api/sessions", "/api/site-visits/extra", "/api/site-visits//", "/chat"} {
		recorder := httptest.NewRecorder()
		gateway.ServeHTTP(recorder, httptest.NewRequest(http.MethodPost, path, nil))
		if recorder.Code != http.StatusNoContent {
			t.Fatalf("%s: status=%d, want the request to be delegated", path, recorder.Code)
		}
	}
	if len(delegated) != 4 {
		t.Fatalf("delegated=%v, want every path except the endpoint itself", delegated)
	}
	if value := service.Snapshot(time.Now()); value.TodayPV != 0 {
		t.Fatalf("a delegated request must not be counted: %+v", value)
	}
}

func TestGatewayServesTheTrailingSlashSpelling(t *testing.T) {
	service, err := Open(Options{Workspace: t.TempDir(), Logger: discardLogger()})
	if err != nil {
		t.Fatalf("open service: %v", err)
	}
	defer service.Close()
	next := http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("the endpoint must answer its own trailing-slash spelling")
	})
	gateway := Gateway(service, next)

	// nginx dispatches both spellings to Go; the cookie path covers both, so the
	// counted visitor stays the same.
	recorder := httptest.NewRecorder()
	gateway.ServeHTTP(recorder, httptest.NewRequest(http.MethodPost, Path+"/", nil))
	if recorder.Code != http.StatusAccepted {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	cookies := recorder.Result().Cookies()
	if len(cookies) != 1 || !validVisitorID(cookies[0].Value) {
		t.Fatalf("cookies=%v", cookies)
	}
	request := httptest.NewRequest(http.MethodPost, Path, nil)
	request.AddCookie(cookies[0])
	recorder = httptest.NewRecorder()
	gateway.ServeHTTP(recorder, request)
	if recorder.Code != http.StatusAccepted {
		t.Fatalf("status=%d", recorder.Code)
	}
	waitFor(t, "one visitor across both spellings", func() bool {
		snapshot := service.Snapshot(time.Now())
		return snapshot.TodayUV == 1 && snapshot.TodayPV == 2
	})
}

func TestGatewayWithoutAServiceStillServesOtherPaths(t *testing.T) {
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/sessions" {
			t.Errorf("unexpected delegation of %s", r.URL.Path)
		}
		w.WriteHeader(http.StatusNoContent)
	})
	gateway := Gateway(nil, next)

	for _, method := range []string{http.MethodPost, http.MethodGet} {
		recorder := httptest.NewRecorder()
		gateway.ServeHTTP(recorder, httptest.NewRequest(method, Path, nil))
		if recorder.Code != http.StatusServiceUnavailable {
			t.Fatalf("%s: status=%d, want 503", method, recorder.Code)
		}
		if cache := recorder.Header().Get("Cache-Control"); cache != "no-store" {
			t.Fatalf("%s: Cache-Control=%q, want no-store", method, cache)
		}
	}
	// An unsupported method stays a protocol answer even while statistics are
	// unavailable.
	recorder := httptest.NewRecorder()
	gateway.ServeHTTP(recorder, httptest.NewRequest(http.MethodPut, Path, nil))
	if recorder.Code != http.StatusMethodNotAllowed {
		t.Fatalf("status=%d, want 405", recorder.Code)
	}
	recorder = httptest.NewRecorder()
	gateway.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/api/sessions", nil))
	if recorder.Code != http.StatusNoContent {
		t.Fatalf("a broken statistics store must not affect other routes: status=%d", recorder.Code)
	}
}

func TestGatewayMarksTheVisitorCookieSecureBehindHTTPS(t *testing.T) {
	service, err := Open(Options{Workspace: t.TempDir(), Logger: discardLogger()})
	if err != nil {
		t.Fatalf("open service: %v", err)
	}
	defer service.Close()
	gateway := Gateway(service, http.NotFoundHandler())

	for scheme, want := range map[string]bool{"https": true, "http": false} {
		request := httptest.NewRequest(http.MethodPost, Path, nil)
		request.Header.Set("X-Forwarded-Proto", scheme)
		recorder := httptest.NewRecorder()
		gateway.ServeHTTP(recorder, request)
		cookies := recorder.Result().Cookies()
		if len(cookies) != 1 {
			t.Fatalf("%s: cookies=%v", scheme, cookies)
		}
		if cookies[0].Secure != want {
			t.Fatalf("%s: Secure=%v, want %v", scheme, cookies[0].Secure, want)
		}
	}
}

func TestGatewayProjectsTheNewReportingDayWithoutTraffic(t *testing.T) {
	clock := &testClock{at: at(t, "2026-09-10 23:00:00")}
	aggregator := newTestAggregator(t, testPath(t), clock)
	defer func() { _ = aggregator.store.close() }()
	aggregator.apply(visitEvent{visitorID: visitorHex(1), receivedAt: clock.at})
	aggregator.flushForced(clock.at)
	aggregator.publish(clock.at)

	// The handler is driven directly here so the assertions do not race with the
	// worker that Open would start.
	gateway := gateway(&Service{aggregator: aggregator}, http.NotFoundHandler(), clock.now)
	recorder := httptest.NewRecorder()
	gateway.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, Path, nil))
	snapshot := decodeSnapshot(t, recorder)
	if snapshot.Date != "2026-09-10" || snapshot.TodayPV != 1 || snapshot.TotalPV != 1 {
		t.Fatalf("unexpected snapshot before midnight: %+v", snapshot)
	}

	clock.at = at(t, "2026-09-11 00:00:03")
	recorder = httptest.NewRecorder()
	gateway.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, Path, nil))
	snapshot = decodeSnapshot(t, recorder)
	if snapshot.Date != "2026-09-11" || snapshot.TodayUV != 0 || snapshot.TodayPV != 0 {
		t.Fatalf("a read after midnight must not report yesterday: %+v", snapshot)
	}
	if snapshot.TotalPV != 1 {
		t.Fatalf("a read after midnight must keep the running total: %+v", snapshot)
	}
}
