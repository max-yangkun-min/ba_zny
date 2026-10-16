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

const pythonScrapeTimeout = 5 * time.Second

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
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}
}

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
	header.Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_, _ = io.WriteString(w, body)
}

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
	builder.WriteString("\n")
	for _, name := range familyOrder {
		builder.WriteString(families[name].String())
	}
	return builder.String()
}

type metricFamily struct {
	help   string
	typeID string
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

func familyNameOf(line string, prefixLen int) string {
	rest := line[prefixLen:]
	if index := strings.IndexByte(rest, ' '); index >= 0 {
		return rest[:index]
	}
	return rest
}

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
