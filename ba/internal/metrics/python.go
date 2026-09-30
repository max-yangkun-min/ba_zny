package metrics

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

// pythonScrapeTimeout bounds the internal fetch. A slow or hung Python worker
// must not turn a Prometheus scrape into an outage of the metrics endpoint
// itself: the Go half is always available, and the merged body degrades to it.
const pythonScrapeTimeout = 5 * time.Second

// maxPythonMetricsBytes caps the merged body. Python's exposition is a few
// hundred KB at most; the bound exists so a malfunctioning upstream cannot make
// the gateway allocate without limit while answering a scrape.
const maxPythonMetricsBytes = 8 << 20

// PythonCollector fetches the Python server's exposition bodies and appends them
// to the gateway's own.
//
// Why textual merging instead of re-registering Python's counters in this
// registry: the two processes keep separate registries, and re-exporting would
// require the gateway to know every metric name Python defines. Those names
// change as the server is instrumented, so any list kept here is stale the next
// time someone adds a counter — and it would fail silently, by simply not
// publishing the new series. Splicing the text keeps Python's own
// instrumentation authoritative: whatever it exposes is what a scrape sees.
//
// The cost is that a scrape performs one internal HTTP request per Python
// worker, on the same order as the scrape interval. Prometheus scrapes every
// 15-60s, so this is off every hot path.
type PythonCollector struct {
	urls   []string
	client *http.Client
}

// NewPythonCollector returns a collector over the given worker URLs. No URLs
// disables the merge: the endpoint then serves the gateway's own metrics only,
// which is the right answer when the gateway runs without a Python upstream.
func NewPythonCollector(urls ...string) *PythonCollector {
	cleaned := make([]string, 0, len(urls))
	for _, url := range urls {
		if trimmed := strings.TrimSpace(url); trimmed != "" {
			cleaned = append(cleaned, trimmed)
		}
	}
	return &PythonCollector{
		urls: cleaned,
		client: &http.Client{
			Timeout: pythonScrapeTimeout,
			// A redirect would silently move the scrape to an unrelated host;
			// the upstream address is deployment configuration, not a hint.
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}
}

// fetchAll scrapes every worker and returns their bodies in a stable order.
//
// A worker that fails is skipped rather than failing the scrape: the metrics
// endpoint must keep reporting the workers that are healthy, and the
// metrics_merge_total series records which workers were missed.
// fetchAll scrapes every upstream concurrently, so an unreachable one (for
// example the idle runner slot) costs one timeout rather than adding up.
func (c *PythonCollector) fetchAll(ctx context.Context) []string {
	results := make([]string, len(c.urls))
	var wg sync.WaitGroup
	for i, url := range c.urls {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if body, ok := c.fetch(ctx, url); ok {
				results[i] = body
			}
		}()
	}
	wg.Wait()
	bodies := make([]string, 0, len(results))
	for _, body := range results {
		if body != "" {
			bodies = append(bodies, body)
		}
	}
	return bodies
}

// fetch returns one worker's exposition body, or ok=false when it could not be
// obtained. A failure is never fatal to the scrape.
func (c *PythonCollector) fetch(ctx context.Context, url string) (string, bool) {
	started := time.Now()
	defer func() { mergedScrapeDuration.Observe(time.Since(started).Seconds()) }()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		mergedScrapeTotal.WithLabelValues("request_error").Inc()
		return "", false
	}
	request.Header.Set("Accept", "text/plain;version=0.0.4")
	response, err := c.client.Do(request)
	if err != nil {
		mergedScrapeTotal.WithLabelValues("transport_error").Inc()
		return "", false
	}
	defer func() { _ = response.Body.Close() }()
	if response.StatusCode != http.StatusOK {
		mergedScrapeTotal.WithLabelValues("status_" + statusClass(response.StatusCode)).Inc()
		_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 4096))
		return "", false
	}
	// Read one byte past the cap so an oversized body is detected rather than
	// silently truncated into invalid exposition text (a half-written line would
	// make the whole scrape fail to parse).
	body, err := io.ReadAll(io.LimitReader(response.Body, maxPythonMetricsBytes+1))
	if err != nil {
		mergedScrapeTotal.WithLabelValues("read_error").Inc()
		return "", false
	}
	if len(body) > maxPythonMetricsBytes {
		mergedScrapeTotal.WithLabelValues("too_large").Inc()
		return "", false
	}
	mergedScrapeTotal.WithLabelValues("ok").Inc()
	return string(body), true
}

// serveMerged writes the gateway's metrics followed by Python's.
//
// The gateway's own body is rendered first because it is generated from an
// in-process registry and cannot fail; Python's half is best effort.
func ServeMerged(w http.ResponseWriter, r *http.Request, collector *PythonCollector, local http.Handler) {
	var buffer bytes.Buffer
	recorder := &bufferingResponseWriter{header: http.Header{}, body: &buffer}
	local.ServeHTTP(recorder, r)

	status := recorder.status
	if status == 0 {
		status = http.StatusOK
	}
	if status != http.StatusOK {
		// The local handler answers non-200 for a rendering failure. Forward it
		// untouched rather than merging: half an exposition is worse than a
		// clean error Prometheus records as a failed scrape.
		copyHeaders(w.Header(), recorder.header)
		w.WriteHeader(status)
		_, _ = w.Write(buffer.Bytes())
		return
	}

	body := buffer.String()
	if pythonBodies := collector.fetchAll(r.Context()); len(pythonBodies) > 0 {
		body = mergeExposition(body, pythonBodies)
	}

	header := w.Header()
	copyHeaders(header, recorder.header)
	header.Set("Content-Type", recorder.header.Get("Content-Type"))
	header.Del("Content-Length")
	// The merged body changes on every scrape; a cached copy would pin one
	// process's counters and hide a restart.
	header.Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_, _ = io.WriteString(w, body)
}

// mergeExposition joins the gateway's body with one or more Python workers'
// bodies into a single valid document.
//
// Prometheus' text format requires every sample of a metric family to appear
// contiguously, with the family's HELP and TYPE emitted exactly once. Simply
// appending N workers' bodies violates both: each worker exports the same
// families, so a scraped metric name would repeat its TYPE line and its samples
// would be interleaved with other families — the whole scrape is then rejected
// as a duplicate metric.
//
// Each Python worker owns an independent registry, so a counter like
// http_requests_total is per-process and the deployment total is their sum.
// Samples with identical label sets are therefore added; everything else is
// preserved. This is the same aggregation a Prometheus multiprocess collector
// performs, done at the exposition layer because the Go gateway is the one
// process that can see all the workers.
func mergeExposition(local string, pythonBodies []string) string {
	if !strings.HasSuffix(local, "\n") {
		local += "\n"
	}
	familyOrder, families := aggregateFamilies(pythonBodies)
	if len(familyOrder) == 0 {
		return local
	}
	var builder strings.Builder
	builder.Grow(len(local) + 4096)
	builder.WriteString(local)
	// A blank line separates the gateway's last sample from Python's first
	// comment; without it the two would concatenate into one unparseable line.
	builder.WriteString("\n")
	for _, name := range familyOrder {
		builder.WriteString(families[name].String())
	}
	return builder.String()
}

// metricFamily accumulates one Python family across all workers.
type metricFamily struct {
	help   string
	typeID string
	// samples preserves first-seen order so the output is stable across
	// scrapes; a map alone would reorder the exposition on every request and
	// make diffs unreadable.
	order  []string
	values map[string]float64
}

// String renders the family back into exposition text.
func (f *metricFamily) String() string {
	var builder strings.Builder
	if f.help != "" {
		builder.WriteString(f.help)
		builder.WriteString("\n")
	}
	if f.typeID != "" {
		builder.WriteString(f.typeID)
		builder.WriteString("\n")
	}
	for _, labels := range f.order {
		builder.WriteString(labels)
		builder.WriteString(" ")
		builder.WriteString(formatFloat(f.values[labels]))
		builder.WriteString("\n")
	}
	return builder.String()
}

// aggregateFamilies merges the workers' bodies into per-family documents.
//
// Returns the family names in first-seen order plus the aggregated families.
func aggregateFamilies(bodies []string) ([]string, map[string]*metricFamily) {
	order := make([]string, 0, 32)
	families := make(map[string]*metricFamily, 32)
	for _, body := range bodies {
		for _, line := range strings.Split(body, "\n") {
			line = strings.TrimRight(line, "\r")
			if line == "" {
				continue
			}
			switch {
			case strings.HasPrefix(line, "# HELP "):
				name := familyNameOf(line, len("# HELP "))
				family := ensureFamily(families, &order, name)
				if family.help == "" {
					family.help = line
				}
			case strings.HasPrefix(line, "# TYPE "):
				name := familyNameOf(line, len("# TYPE "))
				family := ensureFamily(families, &order, name)
				if family.typeID == "" {
					family.typeID = line
				}
			case strings.HasPrefix(line, "#"):
				// Another comment form; dropped because comments play no part in
				// the parsed value and would only be duplicated per worker.
			default:
				name, labels, value, ok := parseSample(line)
				if !ok {
					continue
				}
				family := ensureFamily(families, &order, name)
				if _, seen := family.values[labels]; !seen {
					family.order = append(family.order, labels)
				}
				family.values[labels] += value
			}
		}
	}
	return order, families
}

func ensureFamily(families map[string]*metricFamily, order *[]string, name string) *metricFamily {
	if family, ok := families[name]; ok {
		return family
	}
	family := &metricFamily{values: make(map[string]float64)}
	families[name] = family
	*order = append(*order, name)
	return family
}

// familyNameOf extracts the metric name from a HELP or TYPE line.
func familyNameOf(line string, prefixLen int) string {
	rest := line[prefixLen:]
	if index := strings.IndexByte(rest, ' '); index >= 0 {
		return rest[:index]
	}
	return rest
}

// parseSample splits `name{labels} value` into its name, label set and value.
//
// The label set is kept verbatim as the aggregation key: two samples combine
// exactly when their full label sets are textually identical, which is the same
// equality Prometheus applies to a metric.
func parseSample(line string) (name, labels string, value float64, ok bool) {
	index := strings.LastIndexByte(line, ' ')
	if index <= 0 {
		return "", "", 0, false
	}
	sample := strings.TrimSpace(line[:index])
	parsed, err := strconv.ParseFloat(strings.TrimSpace(line[index+1:]), 64)
	if err != nil {
		return "", "", 0, false
	}
	if sample == "" {
		return "", "", 0, false
	}
	name = sample
	if brace := strings.IndexByte(sample, '{'); brace >= 0 {
		name = sample[:brace]
	}
	return name, sample, parsed, true
}

// formatFloat renders a value the way the exposition format expects: an
// integer-valued counter must not gain a spurious decimal point, and exponents
// are avoided so the output stays readable in a diff.
func formatFloat(value float64) string {
	if value == math.Trunc(value) && math.Abs(value) < 1e15 {
		return strconv.FormatInt(int64(value), 10)
	}
	return strconv.FormatFloat(value, 'f', -1, 64)
}

// bufferingResponseWriter captures the local handler's output so it can be
// combined with Python's before any byte reaches the client.
type bufferingResponseWriter struct {
	header http.Header
	body   *bytes.Buffer
	status int
}

func (w *bufferingResponseWriter) Header() http.Header { return w.header }

func (w *bufferingResponseWriter) WriteHeader(status int) {
	if w.status == 0 {
		w.status = status
	}
}

func (w *bufferingResponseWriter) Write(data []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	return w.body.Write(data)
}

func copyHeaders(destination, source http.Header) {
	for key, values := range source {
		for _, value := range values {
			destination.Add(key, value)
		}
	}
}

// PythonMetricsURL builds one worker's internal scrape address.
func PythonMetricsURL(host string, port string) string {
	if strings.TrimSpace(port) == "" {
		return ""
	}
	return fmt.Sprintf("http://%s:%s/metrics", host, port)
}

// WorkerMetricsURLs lists the scrape address of every Python worker.
//
// Every worker is its own process with its own in-memory registry, so scraping
// only the first one would silently drop the counters, chats, event-loop lag
// and admission state of all the others — a deployment running 4 workers would
// report roughly a quarter of its Python traffic and look healthy doing it.
//
// The port layout is the one docker/runtime/entrypoint.sh allocates: HTTP
// workers take internalPort + 2*i, with the odd ports left to the Go gateway.
// Recomputing it here rather than reading a configuration value keeps the
// gateway working against a container that exports only the two variables the
// entrypoint already sets.
//
// The daemon worker on internalPort-1 is scraped too, but only when the
// entrypoint actually started one (workers > 1). It no longer serves just
// WebSockets: nginx pins /api/browser/{ws,command,status} to it, because the
// extension connection table is process-local state (#2958). Leaving it out
// would drop exactly the traffic that centralisation made single-homed — its
// request counts, latencies and admission rejections — and a failure on that
// path would be invisible on the aggregated endpoint.
func WorkerMetricsURLs(host, internalPort string, workers int) []string {
	base, err := strconv.Atoi(strings.TrimSpace(internalPort))
	if err != nil || base <= 0 {
		return nil
	}
	if workers < 1 {
		workers = 1
	}
	urls := make([]string, 0, workers+1)
	for index := 0; index < workers; index++ {
		urls = append(urls, PythonMetricsURL(host, strconv.Itoa(base+2*index)))
	}
	// Single-worker deployments have no separate daemon process; base-1 is
	// nobody's port there and scraping it would only log transport errors.
	if workers > 1 && base-1 > 0 {
		urls = append(urls, PythonMetricsURL(host, strconv.Itoa(base-1)))
	}
	return urls
}

// PythonWorkerCount reads the configured worker count.
//
// This counts HTTP workers only; the daemon worker on internalPort-1 is not one
// of them and is added separately by WorkerMetricsURLs. It used to be left out
// of the scrape entirely on the grounds that it served no HTTP traffic — that
// stopped being true once nginx pinned the browser channel to it (#2958), so
// the exclusion now lives in one place instead of being implied here.
//
// Absent or unparseable configuration means a single worker, which matches the
// entrypoint's own default and keeps a `ba serve` run against a hand-started
// uvicorn working.
func PythonWorkerCount() int {
	raw := strings.TrimSpace(os.Getenv(workerCountEnvName))
	if raw == "" {
		return 1
	}
	count, err := strconv.Atoi(raw)
	if err != nil || count < 1 {
		return 1
	}
	return count
}

const workerCountEnvName = "BLADE_AGENT_PYTHON_WORKERS"
