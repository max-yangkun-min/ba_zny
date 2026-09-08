package admission

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"runtime"
	"sync"
	"testing"
	"time"
)

func TestGlobalPoolIsBoundedAndControlHasReservedCapacity(t *testing.T) {
	budgets := New()
	budgets.limits[0] = limits{total: 1, perUser: 1}
	entered, finish := make(chan struct{}), make(chan struct{})
	unblock := sync.OnceFunc(func() { close(finish) })
	defer unblock()
	done := make(chan struct{})
	go func() {
		defer close(done)
		budgets.Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if !AdmitVerifiedUser(r.Context(), "a") || !AdmitVerifiedUser(r.Context(), "a") || AdmitVerifiedUser(r.Context(), "b") {
				t.Error("request reservation was not idempotent or identity changed")
			}
			close(entered)
			<-finish
		})).ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/api/work", nil))
	}()
	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		t.Fatal("request did not enter")
	}
	rejected := httptest.NewRecorder()
	budgets.Handler(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("global overflow reached authentication")
	})).ServeHTTP(rejected, httptest.NewRequest("GET", "/api/work", nil))
	if rejected.Code != 429 || rejected.Header().Get("Retry-After") != "1" {
		t.Fatalf("overflow response = %d %v", rejected.Code, rejected.Header())
	}
	control := httptest.NewRecorder()
	budgets.Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !AdmitVerifiedUser(r.Context(), "a") {
			t.Error("ordinary pool exhausted control user capacity")
		}
		w.WriteHeader(204)
	})).ServeHTTP(control, httptest.NewRequest("GET", "/api/version", nil))
	if control.Code != 204 {
		t.Fatalf("control response = %d", control.Code)
	}
	unblock()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("request did not release")
	}
	if len(budgets.users) != 0 || budgets.active != [3]int{} {
		t.Fatalf("reservations leaked: users=%v active=%v", budgets.users, budgets.active)
	}
}

func TestPanicReleasesReservations(t *testing.T) {
	budgets := New()
	func() {
		defer func() { _ = recover() }()
		budgets.Handler(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
			AdmitVerifiedUser(r.Context(), "a")
			panic("failed execution")
		})).ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/api/work", nil))
	}()
	if len(budgets.users) != 0 || budgets.active != [3]int{} {
		t.Fatalf("panic leaked reservations: users=%v active=%v", budgets.users, budgets.active)
	}
}

func TestRejectionAggregationBoundsSamplesAndUsesOneTimer(t *testing.T) {
	budgets := New()
	budgets.mu.Lock()
	for i := 0; i < 100; i++ {
		budgets.recordRejectionLocked(0, fmt.Sprintf("user-%d", i), "ls")
	}
	timer := budgets.logTimer
	for i := 0; i < 1000; i++ {
		budgets.recordRejectionLocked(0, "user-0", "ls")
	}
	if budgets.logTimer != timer || len(budgets.samples) != 32 || budgets.omitted != 68 || budgets.rejected["ordinary.user"] != 1100 || budgets.samples[rejectionKey{0, "ls", "user-0"}] != 1001 {
		t.Error("rejection aggregation is unbounded or lost counts")
	}
	timer.Reset(0) // Flush without any subsequent rejection or server shutdown.
	budgets.mu.Unlock()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		budgets.mu.Lock()
		done := budgets.logTimer == nil && len(budgets.rejected) == 0
		budgets.mu.Unlock()
		if done {
			return
		}
		runtime.Gosched()
	}
	t.Fatal("timer did not flush the completed burst")
}

func TestEarlyRejectionsUseFixedRouteFamilies(t *testing.T) {
	budgets := New()
	budgets.limits[0].total = 0
	for path, family := range map[string]string{
		"/api/sessions/private-session/app-cli":           "app-cli",
		"/api/sessions/private-session/app-mirror/health": "app-mirror-health",
		"/api/sessions/private-session/ls/private-file":   "ls",
		"/api/observability/status":                       "observability",
	} {
		budgets.Handler(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("overflow reached authentication") })).ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", path, nil))
		budgets.mu.Lock()
		count := budgets.samples[rejectionKey{0, family, ""}]
		budgets.mu.Unlock()
		if count != 1 {
			t.Errorf("missing route family %s", family)
		}
	}
	budgets.mu.Lock()
	budgets.logTimer.Stop()
	budgets.mu.Unlock()
}

func TestTransportIsBoundedIndependentlyAndNestedHandlerSharesLease(t *testing.T) {
	b := New()
	b.limits = [3]limits{{1, 1}, {1, 1}, {1, 0}}
	entered, release := make(chan struct{}), make(chan struct{})
	done := make(chan struct{})
	unblock := sync.OnceFunc(func() { close(release) })
	defer unblock()
	handler := b.Handler(b.Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !AdmitVerifiedUser(r.Context(), "user") {
			t.Error("transport incorrectly required user budget")
		}
		close(entered)
		<-release
	})))
	go func() {
		defer close(done)
		handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/api/sessions/s/browser/stream", nil))
	}()
	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		t.Fatal("nested handlers double charged")
	}
	invoke := func(method, path string) int {
		t.Helper()
		result := httptest.NewRecorder()
		b.Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) })).ServeHTTP(result, httptest.NewRequest(method, path, nil))
		return result.Code
	}
	if got := invoke("GET", "/api/sessions/other/app-mirror/stream"); got != 429 {
		t.Fatalf("transport overflow %d", got)
	}
	for _, tc := range [][2]string{{"GET", "/api/sessions/s/work"}, {"POST", "/api/browser-extension/sessions/s/stop"}, {"GET", "/api/health"}} {
		if got := invoke(tc[0], tc[1]); got != 204 {
			t.Errorf("independent %v=%d", tc, got)
		}
	}
	unblock()
	<-done
	if got := invoke("GET", "/api/sessions/s/browser/stream"); got != 204 {
		t.Fatalf("transport did not release %d", got)
	}
}

func TestControlAndTransportShapesAreExact(t *testing.T) {
	for _, tc := range []struct {
		method, path string
		group        int
	}{
		{"OPTIONS", "/api/auth/me", 1}, {"OPTIONS", "/socket.io/", 1}, {"OPTIONS", "/api/internal/whoami", 1},
		{"GET", "/api/health", 1}, {"POST", "/api/health", 0}, {"GET", "/api/health/runtime", 0},
		{"POST", "/api/browser-extension/sessions/s/stop", 1}, {"GET", "/api/browser-extension/sessions/s/stop", 0},
		{"POST", "/api/sessions/s/background-tasks/t/stop", 1}, {"DELETE", "/api/sessions/s/computers/c/exec/e", 1},
		{"GET", "/api/sessions/s/browser/stream", 2}, {"GET", "/api/sessions/s/app-mirror/stream", 2},
		{"POST", "/api/sessions/s/browser/stream", 0}, {"GET", "/api/sessions/s/browser/stream/extra", 0},
	} {
		req := httptest.NewRequest(tc.method, tc.path, nil)
		req.Header.Set("Upgrade", "websocket")
		if got := requestGroup(req); got != tc.group {
			t.Errorf("%s %s group=%d, want %d", tc.method, tc.path, got, tc.group)
		}
	}
}
