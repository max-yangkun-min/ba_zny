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
			//lint:ignore SA4000 Repeated admission has side effects and verifies identity stability.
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
	timer.Reset(0)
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
		"/api/sessions/private-session/app-cli":         "app-cli",
		"/api/sessions/private-session/ls/private-file": "ls",
		"/api/observability/status":                     "observability",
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
	for _, path := range []string{"/api/sessions/s/browser/stream", "/api/app-tools/connect"} {
		t.Run(path, func(t *testing.T) {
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
				handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", path, nil))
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
			if got := invoke("GET", "/api/sessions/other/browser/stream"); got != 429 {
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
		})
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
		{"GET", "/api/sessions/s/browser/stream", 2},
		{"GET", "/api/browser/ws", 2}, {"POST", "/api/browser/command", 0},
		{"GET", "/api/app-tools/connect", 2}, {"GET", "/api/app-tools/connect/", 2},
		{"POST", "/api/app-tools/connect", 0}, {"GET", "/api/app-tools/connect/extra", 0},
		{"POST", "/api/sessions/s/browser/stream", 0}, {"GET", "/api/sessions/s/browser/stream/extra", 0},
	} {
		req := httptest.NewRequest(tc.method, tc.path, nil)
		req.Header.Set("Upgrade", "websocket")
		if got := requestGroup(req); got != tc.group {
			t.Errorf("%s %s group=%d, want %d", tc.method, tc.path, got, tc.group)
		}
	}
}

// A preview page's hot-reload socket stays open for as long as the page does.
// Charging it to the ordinary pool would let a few idle preview tabs consume a
// user's whole per-user budget, so these belong with the other long-lived
// streams in the transport pool — while an ordinary request to the same path
// stays ordinary.
func TestSandboxPortUpgradesUseTheTransportPool(t *testing.T) {
	upgrade := httptest.NewRequest(http.MethodGet, "/proxy/session-1/3000/hmr", nil)
	upgrade.Header.Set("Upgrade", "websocket")
	upgrade.Header.Set("Connection", "Upgrade")
	if group := requestGroup(upgrade); group != 2 {
		t.Fatalf("a preview upgrade is in group %q, want transport", groupName(group))
	}

	plain := httptest.NewRequest(http.MethodGet, "/proxy/session-1/3000/index.html", nil)
	if group := requestGroup(plain); group != 0 {
		t.Fatalf("a plain preview request is in group %q, want ordinary", groupName(group))
	}

	elsewhere := httptest.NewRequest(http.MethodGet, "/api/sessions/s1/messages", nil)
	elsewhere.Header.Set("Upgrade", "websocket")
	if group := requestGroup(elsewhere); group != 0 {
		t.Fatalf("an upgrade outside the preview proxy is in group %q, want ordinary", groupName(group))
	}

	if New().limits[2].perUser != 0 {
		t.Fatal("the transport pool must not carry a per-user cap")
	}
}

func TestMetricsScrapesBypassFullOrdinaryPool(t *testing.T) {
	budgets := New()
	budgets.limits[0] = limits{total: 0, perUser: 1}
	handler := budgets.Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusOK) }))
	for _, method := range []string{http.MethodGet, http.MethodHead, http.MethodPost} {
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, httptest.NewRequest(method, "/metrics", nil))
		want := http.StatusOK
		if method == http.MethodPost {
			want = http.StatusTooManyRequests
		}
		if response.Code != want {
			t.Fatalf("%s /metrics = %d, want %d", method, response.Code, want)
		}
	}
}
