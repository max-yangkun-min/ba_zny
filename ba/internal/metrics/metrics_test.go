package metrics

import (
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/observability"
)

// renderRegistry returns the exposition text the package registry currently
// produces. Asserting on the rendered body rather than on internal counters
// keeps the test honest about what a scrape would actually observe.
func renderRegistry(t *testing.T) string {
	t.Helper()
	recorder := httptest.NewRecorder()
	// An empty Python URL disables the merge, so the body is only this
	// package's own metrics.
	Handler("").ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	if recorder.Code != http.StatusOK {
		t.Fatalf("metrics handler returned %d", recorder.Code)
	}
	return recorder.Body.String()
}

// requestFor builds a GET request for a path, the shape every RouteLabel input
// reaches the middleware in.
func requestFor(path string) *http.Request {
	return httptest.NewRequest(http.MethodGet, path, nil)
}

func histogramCount(t *testing.T, name, route string) uint64 {
	t.Helper()
	families, err := registry.Gather()
	if err != nil {
		t.Fatal(err)
	}
	for _, family := range families {
		if family.GetName() != name {
			continue
		}
		for _, metric := range family.Metric {
			for _, label := range metric.Label {
				if label.GetName() == "route" && label.GetValue() == route {
					return metric.GetHistogram().GetSampleCount()
				}
			}
		}
	}
	return 0
}

func TestWebSocketLifetimeDoesNotDistortProxyLatency(t *testing.T) {
	const route = "sandbox-port-proxy"
	const httpMetric = "blade_agent_go_http_request_duration_seconds"
	const wsMetric = "blade_agent_go_websocket_connection_duration_seconds"
	beforeHTTP := histogramCount(t, httpMetric, route)
	beforeWS := histogramCount(t, wsMetric, route)
	handler := Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Upgrade") == "websocket" {
			w.WriteHeader(http.StatusSwitchingProtocols)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	upgrade := requestFor("/proxy/test/5173/")
	upgrade.Header.Set("Upgrade", "websocket")
	handler.ServeHTTP(httptest.NewRecorder(), upgrade)
	if got := histogramCount(t, wsMetric, route); got != beforeWS+1 {
		t.Fatalf("WebSocket lifetime count = %d, want %d", got, beforeWS+1)
	}
	if got := histogramCount(t, httpMetric, route); got != beforeHTTP {
		t.Fatalf("HTTP latency count after upgrade = %d, want %d", got, beforeHTTP)
	}
	handler.ServeHTTP(httptest.NewRecorder(), requestFor("/proxy/test/5173/"))
	if got := histogramCount(t, httpMetric, route); got != beforeHTTP+1 {
		t.Fatalf("HTTP latency count = %d, want %d", got, beforeHTTP+1)
	}
}

// TestHandlerMergesGoAndPythonExposition checks the property the deployment
// depends on: one scrape returns two valid families, the gateway's first and
// Python's behind it, so a single Prometheus job sees both processes.
//
// The scrape's own request is counted only after its response is rendered, so
// the gateway series appears from the second scrape onward. That is inherent to
// counting in the middleware's defer and is not asserted against: a scrape
// cannot report itself.
func TestHandlerMergesGoAndPythonExposition(t *testing.T) {
	python := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		_, _ = w.Write([]byte(
			"# HELP blade_agent_http_requests_total Total HTTP requests served by the Python server.\n" +
				"# TYPE blade_agent_http_requests_total counter\n" +
				"blade_agent_http_requests_total{method=\"GET\",route=\"search\",status=\"200\"} 3.0\n"))
	}))
	defer python.Close()

	handler := Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		Handler(python.URL).ServeHTTP(w, r)
	}))
	// Two scrapes: the first populates the gateway's own request counter.
	handler.ServeHTTP(httptest.NewRecorder(), requestFor("/metrics"))
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, requestFor("/metrics"))

	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", recorder.Code)
	}
	body := recorder.Body.String()
	if !strings.Contains(body, "blade_agent_go_http_requests_total") {
		t.Fatalf("gateway metrics missing from the merged body:\n%s", body)
	}
	if !strings.Contains(body, `blade_agent_http_requests_total{method="GET",route="search",status="200"} 3`) {
		t.Fatalf("Python metrics missing from the merged body:\n%s", body)
	}
	// The gateway's whole family must be emitted before Python's block starts,
	// or the family's samples interleave and Prometheus rejects the scrape.
	goHelp := strings.Index(body, "# HELP blade_agent_go_http_requests_total ")
	pythonHelp := strings.Index(body, "# HELP blade_agent_http_requests_total Total HTTP requests")
	if goHelp < 0 || pythonHelp < 0 || goHelp > pythonHelp {
		t.Fatalf("family blocks are not ordered (go=%d python=%d)", goHelp, pythonHelp)
	}
	if count := strings.Count(body, "# TYPE blade_agent_go_http_requests_total "); count != 1 {
		t.Fatalf("gateway family TYPE emitted %d times, want exactly 1", count)
	}
}

func TestRouteLabelBoundsCardinality(t *testing.T) {
	// Two different sessions must reduce to one label. A per-session label is
	// the failure this guards: the series count then grows with traffic and the
	// gateway's memory grows with it.
	cases := []struct {
		path string
		want string
	}{
		{"/api/sessions/abc-123/files/x.png", "workspace-transfer"},
		{"/api/sessions/def-456/files/y.png", "workspace-transfer"},
		{"/api/sessions/abc-123/ls", "ls"},
		{"/api/sessions/abc-123/stop", "stop"},
		{"/api/sessions/abc-123/browser/health", "browser-health"},
		{"/api/sessions/abc-123/browser/stream", "sessions"},
		{"/api/sessions/abc-123", "sessions"},
		{"/api/search?q=1", "search"},
		{"/api/projects/9", "projects"},
		{"/api/something-new", "api-other"},
		{"/proxy/abc-123/5173/", "sandbox-port-proxy"},
		{"/app-proxy/my-app", "published-app-proxy"},
		{"/socket.io/", "socketio"},
		{"/metrics", "observability"},
		{"/healthz", "healthz"},
		{"/assets/index-abc.js", "static"},
		{"/", "root"},
	}
	for _, tc := range cases {
		r := httptest.NewRequest(http.MethodGet, tc.path, nil)
		if got := RouteLabel(r); got != tc.want {
			t.Errorf("RouteLabel(%q) = %q, want %q", tc.path, got, tc.want)
		}
	}
}

func TestMergeExpositionKeepsFamiliesParseable(t *testing.T) {
	local := "# HELP a alpha\n# TYPE a gauge\na 1\n"
	python := "# HELP b beta\n# TYPE b counter\nb 2\n"
	merged := mergeExposition(local, []string{python})
	// The blank line separator is what keeps the last Go sample from running
	// into Python's first comment; without it the whole scrape fails to parse.
	if !strings.Contains(merged, "a 1\n\n# HELP b beta") {
		t.Fatalf("samples and comments are not separated:\n%q", merged)
	}
	if !strings.HasSuffix(merged, "\n") {
		t.Fatalf("merged body must end with a newline: %q", merged)
	}
}

func TestMergeExpositionWithoutLocalTrailingNewline(t *testing.T) {
	merged := mergeExposition("a 1", []string{"b 2\n"})
	if !strings.HasPrefix(merged, "a 1\n\n") {
		t.Fatalf("unexpected merge result: %q", merged)
	}
	if !strings.Contains(merged, "b 2") {
		t.Fatalf("the python body was dropped: %q", merged)
	}
}

func TestMergeExpositionEmptyPython(t *testing.T) {
	if got := mergeExposition("a 1\n", []string{"\n\n"}); got != "a 1\n" {
		t.Fatalf("an empty Python body must leave the local body untouched: %q", got)
	}
	if got := mergeExposition("a 1\n", nil); got != "a 1\n" {
		t.Fatalf("no Python bodies must leave the local body untouched: %q", got)
	}
}

// TestMergeExpositionSumsAcrossWorkers is the property that makes multi-worker
// scraping correct: each Python process owns an independent registry, so the
// deployment total is the sum of the workers' samples, expressed once per label
// set.
func TestMergeExpositionSumsAcrossWorkers(t *testing.T) {
	worker := func(value string) string {
		return "# HELP blade_agent_http_requests_total reqs\n" +
			"# TYPE blade_agent_http_requests_total counter\n" +
			"blade_agent_http_requests_total{route=\"search\"} " + value + "\n"
	}
	merged := mergeExposition("", []string{worker("3"), worker("4"), worker("5")})

	// One TYPE line for the family, not one per worker: a duplicate TYPE makes
	// Prometheus reject the entire scrape.
	if count := strings.Count(merged, "# TYPE blade_agent_http_requests_total "); count != 1 {
		t.Fatalf("family TYPE emitted %d times, want 1:\n%s", count, merged)
	}
	if count := strings.Count(merged, "blade_agent_http_requests_total{route=\"search\"} "); count != 1 {
		t.Fatalf("the label set was emitted %d times, want 1:\n%s", count, merged)
	}
	if !strings.Contains(merged, "blade_agent_http_requests_total{route=\"search\"} 12") {
		t.Fatalf("workers were not summed to 12:\n%s", merged)
	}
}

// TestMergeExpositionKeepsDistinctLabelsetsApart guards against over-aggregating:
// samples that differ in any label are different series and must survive.
func TestMergeExpositionKeepsDistinctLabelsetsApart(t *testing.T) {
	one := "blade_agent_x_total{status=\"200\"} 2\nblade_agent_x_total{status=\"500\"} 1\n"
	two := "blade_agent_x_total{status=\"200\"} 3\nblade_agent_x_total{status=\"500\"} 4\n"
	merged := mergeExposition("", []string{one, two})

	if !strings.Contains(merged, `blade_agent_x_total{status="200"} 5`) {
		t.Fatalf("the 200 series was not summed to 5:\n%s", merged)
	}
	if !strings.Contains(merged, `blade_agent_x_total{status="500"} 5`) {
		t.Fatalf("the 500 series was not summed to 5:\n%s", merged)
	}
}

// TestMergeExpositionPreservesFloatValues checks that summing does not round a
// latency or a fractional gauge to an integer.
func TestMergeExpositionPreservesFloatValues(t *testing.T) {
	merged := mergeExposition("", []string{"m_seconds_sum 0.25\n", "m_seconds_sum 0.5\n"})
	if !strings.Contains(merged, "m_seconds_sum 0.75") {
		t.Fatalf("fractional values were not summed correctly:\n%s", merged)
	}
}

// TestMergeExpositionFirstFamilyOrderIsStable keeps the output deterministic so
// two scrapes can be diffed and the exposition is not reshuffled per request.
func TestMergeExpositionFirstFamilyOrderIsStable(t *testing.T) {
	body := "b_metric 1\na_metric 2\n"
	first := mergeExposition("", []string{body})
	second := mergeExposition("", []string{body})
	if first != second {
		t.Fatalf("output is not deterministic:\n%q\n%q", first, second)
	}
	if strings.Index(first, "b_metric") > strings.Index(first, "a_metric") {
		t.Fatalf("family order should follow first appearance:\n%s", first)
	}
}

func TestServeMergedIncludesPythonBody(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		_, _ = w.Write([]byte("# HELP py python_metric\n# TYPE py counter\npy 7\n"))
	}))
	defer upstream.Close()

	local := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		_, _ = w.Write([]byte("# HELP go go_metric\ngo 1\n"))
	})
	collector := NewPythonCollector(upstream.URL)

	recorder := httptest.NewRecorder()
	ServeMerged(recorder, httptest.NewRequest(http.MethodGet, "/metrics", nil), collector, local)

	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", recorder.Code)
	}
	body := recorder.Body.String()
	for _, want := range []string{"go_metric", "py", "python_metric"} {
		if !strings.Contains(body, want) {
			t.Errorf("merged body is missing %q:\n%s", want, body)
		}
	}
	if got := recorder.Header().Get("Cache-Control"); got != "no-store" {
		t.Errorf("Cache-Control = %q, want no-store", got)
	}
}

func TestServeMergedIncludesRunnerWithoutDuplicateProcessFamilies(t *testing.T) {
	observability.RunStart(false, false)
	observability.RunEnd("completed", time.Millisecond)
	observability.RunStart(true, false)
	observability.RunEnd("completed", time.Millisecond)
	observability.Step("completed", time.Millisecond)
	runner := httptest.NewServer(observability.Handler())
	defer runner.Close()
	python := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("# HELP blade_agent_native_chat_started_total chats\n# TYPE blade_agent_native_chat_started_total counter\nblade_agent_native_chat_started_total{source=\"ui\"} 2\n"))
	}))
	defer python.Close()
	var recorder = httptest.NewRecorder()
	Handler(python.URL, runner.URL).ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	if recorder.Code != http.StatusOK {
		t.Fatalf("gateway metrics status = %d", recorder.Code)
	}
	body := recorder.Body.String()
	for _, sample := range []string{
		`blade_agent_chat_started_total{source="ui"} 1`,
		`blade_agent_chat_started_total{source="sdk"} 1`,
		`blade_agent_native_chat_started_total{source="ui"} 2`,
	} {
		if !strings.Contains(body, sample) {
			t.Fatalf("runner and native counters must retain their own sources, missing %s: %s", sample, body)
		}
	}
	if !strings.Contains(body, "blade_agent_runner_step_duration_seconds") {
		t.Fatal("runner metric family missing from merged gateway scrape")
	}
	if strings.Count(body, "# TYPE go_goroutines ") != 1 || strings.Count(body, "# TYPE process_cpu_seconds_total ") != 1 {
		t.Fatal("runner duplicated gateway Go or process metric families")
	}
}

func TestServeMergedDegradesWhenPythonIsDown(t *testing.T) {
	collector := NewPythonCollector("http://127.0.0.1:1/metrics")
	local := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("go_metric 1\n"))
	})

	recorder := httptest.NewRecorder()
	ServeMerged(recorder, httptest.NewRequest(http.MethodGet, "/metrics", nil), collector, local)

	// A dead Python must not take the metrics endpoint down with it: the Go half
	// is still the gateway's own health.
	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", recorder.Code)
	}
	if !strings.Contains(recorder.Body.String(), "go_metric") {
		t.Fatalf("local metrics missing from degraded body: %q", recorder.Body.String())
	}
}

func TestServeMergedPropagatesLocalFailure(t *testing.T) {
	collector := NewPythonCollector("http://127.0.0.1:1/metrics")
	local := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte("boom"))
	})

	recorder := httptest.NewRecorder()
	ServeMerged(recorder, httptest.NewRequest(http.MethodGet, "/metrics", nil), collector, local)

	// Half an exposition is worse than a clean failure: Prometheus records a
	// non-200 as a failed scrape and the operator sees it as up==0.
	if recorder.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want 500", recorder.Code)
	}
	if strings.Contains(recorder.Body.String(), "py") {
		t.Fatalf("a failed local render must not be merged with upstream: %q", recorder.Body.String())
	}
}

func TestMiddlewareRecordsStatusAndRoute(t *testing.T) {
	handler := Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusTeapot)
		_, _ = w.Write([]byte("teapot"))
	}))

	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/api/search?q=x", nil))

	if recorder.Code != http.StatusTeapot {
		t.Fatalf("status = %d, want %d", recorder.Code, http.StatusTeapot)
	}
	if got := recorder.Body.String(); got != "teapot" {
		t.Fatalf("body = %q, want teapot", got)
	}
	// The middleware must be transparent: it wraps the writer to observe the
	// status, so a body that changed or a status that leaked from the wrapper
	// would break every response.
	if !strings.Contains(renderRegistry(t), `route="search"`) {
		t.Fatal("the search route family was not recorded")
	}
}

func TestMiddlewareCountsImplicitOKStatus(t *testing.T) {
	handler := Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Writing without WriteHeader is a 200; the wrapper must infer it
		// rather than recording the zero value.
		_, _ = w.Write([]byte("ok"))
	}))
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/metrics", nil))

	if !strings.Contains(renderRegistry(t), `method="GET",route="observability",status="200"`) {
		t.Fatal("an implicit 200 was not recorded as such")
	}
}

func TestMiddlewareKeepsFlusherReachable(t *testing.T) {
	// Streaming responses depend on the wrapper exposing Flush; a wrapper that
	// hides it turns a working stream into a buffered or broken response.
	handler := Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		flusher, ok := w.(http.Flusher)
		if !ok {
			t.Error("Flush is not reachable through the middleware")
			return
		}
		_, _ = w.Write([]byte("chunk"))
		flusher.Flush()
	}))
	handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/api/sessions/x/browser/stream", nil))
}

func TestTokenGuard(t *testing.T) {
	t.Setenv(tokenEnvName, "s3cret")
	handler := Handler("")

	unauthorized := httptest.NewRecorder()
	handler.ServeHTTP(unauthorized, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	if unauthorized.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401 without a token", unauthorized.Code)
	}

	// Prometheus can put a parameter in the target URL but cannot set an
	// arbitrary header, so both spellings have to work.
	for name, request := range map[string]*http.Request{
		"query parameter": httptest.NewRequest(http.MethodGet, "/metrics?token=s3cret", nil),
		"bearer header":   httptest.NewRequest(http.MethodGet, "/metrics", nil),
	} {
		if name == "bearer header" {
			request.Header.Set(headerAuthorization, "Bearer s3cret")
		}
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, request)
		if recorder.Code != http.StatusOK {
			t.Errorf("%s: status = %d, want 200", name, recorder.Code)
		}
	}

	wrong := httptest.NewRecorder()
	wrongRequest := httptest.NewRequest(http.MethodGet, "/metrics?token=nope", nil)
	handler.ServeHTTP(wrong, wrongRequest)
	if wrong.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401 for a wrong token", wrong.Code)
	}
}

func TestHandlerOpenWithoutToken(t *testing.T) {
	t.Setenv(tokenEnvName, "")
	handler := Handler("")
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 when no token is configured", recorder.Code)
	}
	if !strings.Contains(recorder.Body.String(), "blade_agent_go_http_requests_total") {
		t.Fatalf("gateway metrics missing from the exposition body:\n%s", recorder.Body.String())
	}
}

func TestPythonMetricsURL(t *testing.T) {
	if got := PythonMetricsURL("127.0.0.1", "18020"); got != "http://127.0.0.1:18020/metrics" {
		t.Fatalf("PythonMetricsURL = %q", got)
	}
	// An empty port disables the merge instead of producing a target that would
	// silently scrape the wrong process.
	if got := PythonMetricsURL("127.0.0.1", ""); got != "" {
		t.Fatalf("PythonMetricsURL with no port = %q, want empty", got)
	}
}

// TestWorkerMetricsURLsFollowsTheEntrypointLayout pins the HTTP worker port
// arithmetic to docker/runtime/entrypoint.sh, which allocates them at
// internalPort + 2*i and leaves the odd ports to the Go gateway. A mismatch
// would scrape the gateway itself or a non-existent process and report a
// fraction of Python's metrics without any error.
//
// The daemon worker at internalPort-1 is scraped as well; that is pinned
// separately by TestWorkerMetricsURLsIncludeTheDaemonWorker.
func TestWorkerMetricsURLsFollowsTheEntrypointLayout(t *testing.T) {
	urls := WorkerMetricsURLs("127.0.0.1", "18020", 4)
	want := []string{
		"http://127.0.0.1:18020/metrics",
		"http://127.0.0.1:18022/metrics",
		"http://127.0.0.1:18024/metrics",
		"http://127.0.0.1:18026/metrics",
	}
	if len(urls) != len(want)+1 {
		t.Fatalf("got %d urls, want %d: %v", len(urls), len(want)+1, urls)
	}
	for index := range want {
		if urls[index] != want[index] {
			t.Errorf("urls[%d] = %q, want %q", index, urls[index], want[index])
		}
	}
	// The odd ports belong to the Go gateway and must never be scraped.
	for _, url := range urls {
		if strings.Contains(url, ":18021/") || strings.Contains(url, ":18023/") {
			t.Errorf("a Go gateway port must not be scraped: %q", url)
		}
	}
}

func TestWorkerMetricsURLsEdgeCases(t *testing.T) {
	// An unparseable or missing port yields no targets rather than a bad URL.
	for _, port := range []string{"", "not-a-port", "0"} {
		if urls := WorkerMetricsURLs("127.0.0.1", port, 2); len(urls) != 0 {
			t.Errorf("port %q produced %v, want none", port, urls)
		}
	}
	// A worker count below 1 still yields the primary worker: the gateway must
	// not end up with no Python metrics because of a bad config value.
	if urls := WorkerMetricsURLs("127.0.0.1", "18020", 0); len(urls) != 1 {
		t.Errorf("workers=0 produced %v, want the primary worker only", urls)
	}
}

func TestPythonWorkerCount(t *testing.T) {
	t.Setenv(workerCountEnvName, "")
	if got := PythonWorkerCount(); got != 1 {
		t.Errorf("unset worker count = %d, want 1", got)
	}
	t.Setenv(workerCountEnvName, "8")
	if got := PythonWorkerCount(); got != 8 {
		t.Errorf("worker count = %d, want 8", got)
	}
	t.Setenv(workerCountEnvName, "bogus")
	if got := PythonWorkerCount(); got != 1 {
		t.Errorf("unparseable worker count = %d, want 1", got)
	}
}

// TestHandlerServesUncompressedBodyWhileMerging is the regression guard for the
// gzip defect: promhttp would compress the Go half when the scraper asked for
// gzip, and appending the plaintext Python half then produced a stream that
// failed to decompress as a whole. Prometheus requests gzip by default, so this
// broke every real scrape while the endpoint still answered 200.
func TestHandlerServesUncompressedBodyWhileMerging(t *testing.T) {
	python := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		_, _ = w.Write([]byte("# HELP py_metric py\n# TYPE py_metric counter\npy_metric 7\n"))
	}))
	defer python.Close()

	handler := Handler(python.URL)
	request := requestFor("/metrics")
	request.Header.Set("Accept-Encoding", "gzip")
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, request)

	if encoding := recorder.Header().Get("Content-Encoding"); encoding != "" {
		t.Fatalf("the merged body must not claim an encoding it does not have: %q", encoding)
	}
	body := recorder.Body.String()
	// The body must be readable plaintext containing both halves. If it were
	// gzip, this assertion would fail on the binary header.
	if !strings.Contains(body, "py_metric 7") {
		t.Fatalf("the python half is not present as plaintext:\n%q", body)
	}
	if !strings.Contains(body, "blade_agent_go_") {
		t.Fatalf("the gateway half is missing:\n%q", body)
	}
}

// TestCollectorAggregatesEveryWorker checks the multi-worker path end to end:
// two workers with independent registries must be summed into one series.
func TestCollectorAggregatesEveryWorker(t *testing.T) {
	start := func(value string) *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
			_, _ = w.Write([]byte(
				"# HELP blade_agent_chat_started_total chats\n" +
					"# TYPE blade_agent_chat_started_total counter\n" +
					"blade_agent_chat_started_total{source=\"ui\"} " + value + "\n"))
		}))
	}
	workerOne := start("10")
	defer workerOne.Close()
	workerTwo := start("32")
	defer workerTwo.Close()

	handler := Handler(workerOne.URL, workerTwo.URL)
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, requestFor("/metrics"))
	body := recorder.Body.String()

	if !strings.Contains(body, `blade_agent_chat_started_total{source="ui"} 42`) {
		t.Fatalf("workers were not aggregated to 42:\n%s", body)
	}
	if count := strings.Count(body, "# TYPE blade_agent_chat_started_total "); count != 1 {
		t.Fatalf("family TYPE emitted %d times, want 1", count)
	}
}

// TestCollectorSkipsAFailedWorker keeps a dead worker from taking the whole
// scrape down: the healthy workers must still be reported.
func TestCollectorSkipsAFailedWorker(t *testing.T) {
	healthy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("healthy_metric 1\n"))
	}))
	defer healthy.Close()

	handler := Handler("http://127.0.0.1:1/metrics", healthy.URL)
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, requestFor("/metrics"))

	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", recorder.Code)
	}
	if !strings.Contains(recorder.Body.String(), "healthy_metric 1") {
		t.Fatalf("the reachable worker was dropped:\n%s", recorder.Body.String())
	}
}

// TestMethodLabelIsBounded is the guard for the unauthenticated-cardinality
// defect: the middleware runs before authentication, so an attacker can send
// unlimited distinct method tokens and every one used to become a permanent
// series in four vectors.
func TestMethodLabelIsBounded(t *testing.T) {
	handler := Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	methods := []string{"FOOA1", "FOOA2", "FOOA3", "XYZZY1", "WIBBLE9", "M-SEARCH", "PRI"}
	for _, method := range methods {
		request := requestFor("/api/search")
		request.Method = method
		handler.ServeHTTP(httptest.NewRecorder(), request)
	}

	body := renderRegistry(t)
	for _, method := range methods {
		if strings.Contains(body, `method="`+method+`"`) {
			t.Errorf("extension method %q became a label value", method)
		}
	}
	// All of them must have collapsed into the single bounded value.
	if !strings.Contains(body, `method="other",route="search"`) {
		t.Fatalf("extension methods did not collapse into \"other\":\n%s", body)
	}
}

// TestAdmissionGaugeIsOrderIndependent is the guard for the stale-absolute-write
// defect: the lease count used to be captured under the budgets lock and
// published after it was released, so two goroutines could publish out of order
// and leave the gauge pinned at a stale value. Deltas commute, so the gauge
// must settle at zero however the operations interleave.
func TestAdmissionGaugeIsOrderIndependent(t *testing.T) {
	var wait sync.WaitGroup
	for index := 0; index < 50; index++ {
		wait.Add(1)
		go func() {
			defer wait.Done()
			ObserveAdmissionActive("ordinary", 1)
			ObserveAdmissionActive("ordinary", -1)
		}()
	}
	wait.Wait()
	if value := gaugeValueFor(t, "ordinary"); value != 0 {
		t.Fatalf("gauge settled at %v, want 0", value)
	}

	// A gauge must not go below zero: an over-release would otherwise panic or
	// report a nonsensical negative concurrency.
	ObserveAdmissionActive("control", -1)
	ObserveAdmissionActive("control", -1)
	if value := gaugeValueFor(t, "control"); value < 0 {
		t.Fatalf("gauge went negative: %v", value)
	}
}

// gaugeValueFor reads one pool's current lease gauge from the rendered body.
func gaugeValueFor(t *testing.T, group string) float64 {
	t.Helper()
	prefix := "blade_agent_go_http_admission_active_requests{group=\"" + group + "\"}"
	for _, line := range strings.Split(renderRegistry(t), "\n") {
		if strings.HasPrefix(line, prefix) {
			value, err := strconv.ParseFloat(strings.TrimSpace(strings.TrimPrefix(line, prefix)), 64)
			if err != nil {
				t.Fatalf("parse %q: %v", line, err)
			}
			return value
		}
	}
	t.Fatalf("no gauge sample for group %q", group)
	return 0
}

func TestMethodLabelKeepsStandardMethods(t *testing.T) {
	for _, method := range []string{
		http.MethodGet, http.MethodHead, http.MethodPost, http.MethodPut,
		http.MethodPatch, http.MethodDelete, http.MethodOptions,
	} {
		if got := MethodLabel(method); got != method {
			t.Errorf("MethodLabel(%q) = %q, want %q", method, got, method)
		}
	}
	if got := MethodLabel(""); got != "unknown" {
		t.Errorf("MethodLabel(\"\") = %q, want unknown", got)
	}
}

// TestWorkerMetricsURLsIncludeTheDaemonWorker pins that the daemon worker is
// scraped in multi-worker deployments.
//
// nginx pins /api/browser/{ws,command,status} to that process because the
// extension connection table is process-local state (#2958). Leaving it out of
// the scrape would drop exactly the traffic centralisation made single-homed:
// its request counts, latencies and admission rejections would be missing from
// the aggregated endpoint, and a failure on that path would be invisible.
func TestWorkerMetricsURLsIncludeTheDaemonWorker(t *testing.T) {
	got := WorkerMetricsURLs("127.0.0.1", "18020", 4)
	want := []string{
		"http://127.0.0.1:18020/metrics",
		"http://127.0.0.1:18022/metrics",
		"http://127.0.0.1:18024/metrics",
		"http://127.0.0.1:18026/metrics",
		"http://127.0.0.1:18019/metrics", // daemon worker: internalPort-1
	}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("WorkerMetricsURLs = %v, want %v", got, want)
	}
}

// TestWorkerMetricsURLsSkipTheDaemonPortForOneWorker keeps single-worker
// deployments unchanged: the entrypoint only starts a separate daemon process
// when workers > 1, so internalPort-1 is nobody's port there and scraping it
// would just log transport errors on every request to /metrics.
func TestWorkerMetricsURLsSkipTheDaemonPortForOneWorker(t *testing.T) {
	for _, workers := range []int{0, 1} {
		got := WorkerMetricsURLs("127.0.0.1", "18020", workers)
		want := []string{"http://127.0.0.1:18020/metrics"}
		if strings.Join(got, ",") != strings.Join(want, ",") {
			t.Fatalf("workers=%d: WorkerMetricsURLs = %v, want %v", workers, got, want)
		}
	}
}
