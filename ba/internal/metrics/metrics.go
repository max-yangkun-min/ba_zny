// Package metrics exports the gateway's Prometheus exposition endpoint.
//
// The Go gateway is the single scrape target for the deployment: it publishes
// its own counters and splices in the Python server's /metrics body, so a
// Prometheus job never has to know that two processes sit behind one address.
// See python.go for why that merge is textual rather than a re-export.
package metrics

import (
	"context"
	"database/sql"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/collectors"
	"github.com/prometheus/client_golang/prometheus/promhttp"
	dto "github.com/prometheus/client_model/go"
)

// namespace matches the Python server's metric prefix so one scrape reads as a
// single service rather than two unrelated exporters.
const namespace = "blade_agent"

// subsystemGo marks gateway-owned series. Python's own counters carry no
// subsystem, so the two halves never collide on a name.
const subsystemGo = "go"

var (
	registry = prometheus.NewRegistry()

	httpRequestsTotal = prometheus.NewCounterVec(prometheus.CounterOpts{
		Namespace: namespace,
		Subsystem: subsystemGo,
		Name:      "http_requests_total",
		Help:      "Total HTTP requests handled by the Go gateway.",
	}, []string{"route", "method", "status"})

	httpRequestDuration = prometheus.NewHistogramVec(prometheus.HistogramOpts{
		Namespace: namespace,
		Subsystem: subsystemGo,
		Name:      "http_request_duration_seconds",
		Help:      "HTTP request duration in seconds observed by the Go gateway.",
		Buckets:   []float64{0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60},
	}, []string{"route", "method"})

	webSocketConnectionDuration = prometheus.NewHistogramVec(prometheus.HistogramOpts{
		Namespace: namespace,
		Subsystem: subsystemGo,
		Name:      "websocket_connection_duration_seconds",
		Help:      "Lifetime of successfully upgraded WebSocket connections handled by the Go gateway.",
		Buckets:   []float64{1, 5, 10, 30, 60, 120, 300, 600, 1800, 3600},
	}, []string{"route"})

	httpRequestSize = prometheus.NewHistogramVec(prometheus.HistogramOpts{
		Namespace: namespace,
		Subsystem: subsystemGo,
		Name:      "http_request_size_bytes",
		Help:      "HTTP request body size in bytes as seen by the Go gateway.",
		Buckets:   []float64{128, 1024, 4096, 16_384, 65_536, 262_144, 1_048_576, 4_194_304, 16_777_216},
	}, []string{"route", "method"})

	httpResponseSize = prometheus.NewHistogramVec(prometheus.HistogramOpts{
		Namespace: namespace,
		Subsystem: subsystemGo,
		Name:      "http_response_size_bytes",
		Help:      "HTTP response body size in bytes as seen by the Go gateway.",
		Buckets:   []float64{128, 1024, 4096, 16_384, 65_536, 262_144, 1_048_576, 4_194_304, 16_777_216},
	}, []string{"route", "method"})

	httpInFlight = prometheus.NewGauge(prometheus.GaugeOpts{
		Namespace: namespace,
		Subsystem: subsystemGo,
		Name:      "http_in_flight_requests",
		Help:      "HTTP requests currently being served by the Go gateway.",
	})

	upstreamRequestsTotal = prometheus.NewCounterVec(prometheus.CounterOpts{
		Namespace: namespace,
		Subsystem: subsystemGo,
		Name:      "upstream_requests_total",
		Help:      "Requests forwarded to the Python fallback by status class.",
	}, []string{"route", "method", "status"})

	// Admission rejections mirror the Python http_admission counters. They are
	// the leading indicator of a capacity problem, and the gateway is the layer
	// that sees a request before any owner routing or authentication.
	admissionRejectedTotal = prometheus.NewCounterVec(prometheus.CounterOpts{
		Namespace: namespace,
		Subsystem: subsystemGo,
		Name:      "http_admission_rejected_total",
		Help:      "Requests rejected by the Go gateway admission budgets.",
	}, []string{"group", "kind", "route"})

	admissionActive = prometheus.NewGaugeVec(prometheus.GaugeOpts{
		Namespace: namespace,
		Subsystem: subsystemGo,
		Name:      "http_admission_active_requests",
		Help:      "Requests currently holding a Go gateway admission lease, by pool.",
	}, []string{"group"})

	dbPoolOpen = prometheus.NewGaugeVec(prometheus.GaugeOpts{
		Namespace: namespace,
		Subsystem: subsystemGo,
		Name:      "db_pool_connections",
		Help:      "Database pool connections by state.",
	}, []string{"db", "state"})

	dbPoolWaitTotal = prometheus.NewCounterVec(prometheus.CounterOpts{
		Namespace: namespace,
		Subsystem: subsystemGo,
		Name:      "db_pool_wait_total",
		Help:      "Cumulative number of times a caller waited for a database connection.",
	}, []string{"db"})

	dbPoolWaitSecondsTotal = prometheus.NewCounterVec(prometheus.CounterOpts{
		Namespace: namespace,
		Subsystem: subsystemGo,
		Name:      "db_pool_wait_seconds_total",
		Help:      "Cumulative seconds callers spent waiting for a database connection.",
	}, []string{"db"})

	mergedScrapeTotal = prometheus.NewCounterVec(prometheus.CounterOpts{
		Namespace: namespace,
		Subsystem: subsystemGo,
		Name:      "metrics_merge_total",
		Help:      "Outcome of fetching the Python /metrics body folded into this endpoint.",
	}, []string{"result"})

	mergedScrapeDuration = prometheus.NewHistogram(prometheus.HistogramOpts{
		Namespace: namespace,
		Subsystem: subsystemGo,
		Name:      "metrics_merge_duration_seconds",
		Help:      "Seconds spent fetching the Python /metrics body.",
		Buckets:   []float64{0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5},
	})
)

// dbPoolSampleInterval matches diag.WatchDBPool so both sampling paths observe
// the pool on the same cadence and their numbers stay comparable.
const dbPoolSampleInterval = 30 * time.Second

func init() {
	registry.MustRegister(
		collectors.NewGoCollector(),
		collectors.NewProcessCollector(collectors.ProcessCollectorOpts{}),
		httpRequestsTotal,
		httpRequestDuration,
		webSocketConnectionDuration,
		httpRequestSize,
		httpResponseSize,
		httpInFlight,
		upstreamRequestsTotal,
		admissionRejectedTotal,
		admissionActive,
		dbPoolOpen,
		dbPoolWaitTotal,
		dbPoolWaitSecondsTotal,
		mergedScrapeTotal,
		mergedScrapeDuration,
	)
}

// ObserveAdmissionRejection records one rejected reservation.
//
// kind distinguishes the two ways the gateway refuses: "global" when the whole
// pool is busy and "user" when only the caller's own allowance is spent. The
// second case is a product-limit hit, not a capacity problem, and conflating
// them sends an on-call reader after the wrong fix.
func ObserveAdmissionRejection(group, kind, route string) {
	admissionRejectedTotal.WithLabelValues(group, kind, route).Inc()
}

// ObserveAdmissionActive adjusts the live lease count for a pool.
//
// Increment and decrement rather than set: the count is captured while the
// budgets lock is held but published after it is released, so two goroutines
// can publish out of order and pin the gauge at a stale value. Ordered deltas
// commute, so the gauge is correct regardless of publication order.
func ObserveAdmissionActive(group string, delta int) {
	gauge := admissionActive.WithLabelValues(group)
	if delta >= 0 {
		gauge.Inc()
		return
	}
	// A gauge rejects going below zero, and a double release would panic. The
	// read-modify-write is not atomic, but the only consequence of losing that
	// race is a gauge left one too high, which the next acquire corrects.
	if gaugeValue(gauge) <= 0 {
		return
	}
	gauge.Dec()
}

// gaugeValue reads a gauge's current value, used only to keep the decrement
// path from going below zero.
func gaugeValue(gauge prometheus.Gauge) float64 {
	metric := &dto.Metric{}
	if err := gauge.Write(metric); err != nil {
		return 0
	}
	return metric.GetGauge().GetValue()
}

// ObserveUpstream reports a request the gateway passed to the Python fallback.
//
// Only the status class is labelled: the exact code is still the upstream's
// answer, but the gateway does not need a series per status to tell "Python is
// up and answering" from "Python is failing".
func ObserveUpstream(route, method string, status int) {
	upstreamRequestsTotal.WithLabelValues(route, method, statusClass(status)).Inc()
}

func statusClass(status int) string {
	switch {
	case status >= 500:
		return "5xx"
	case status >= 400:
		return "4xx"
	case status >= 300:
		return "3xx"
	case status >= 200:
		return "2xx"
	default:
		return "other"
	}
}

// RequestSizeBytes reads the declared body size. A chunked or unknown length
// reports 0 rather than blocking the request to measure it.
func RequestSizeBytes(r *http.Request) int64 {
	if r.ContentLength > 0 {
		return r.ContentLength
	}
	return 0
}

// WatchDBPool publishes connection pool counters on a fixed cadence.
//
// Pool saturation is a plausible explanation for a gateway that fails as a
// whole, and sql.DBStats is the cheapest evidence for it. WaitCount and
// WaitDuration are already cumulative, so they publish as counters directly
// (Add on the delta observed since the previous sample). Re-adding the running
// total each tick would double-count; a gauge would lose the "did this ever
// queue" signal that survives a restart of the reader. Returns when ctx is
// done.
func WatchDBPool(ctx context.Context, database *sql.DB, name string) {
	if database == nil {
		return
	}
	ticker := time.NewTicker(dbPoolSampleInterval)
	defer ticker.Stop()
	var previous sql.DBStats
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			stats := database.Stats()
			dbPoolOpen.WithLabelValues(name, "open").Set(float64(stats.OpenConnections))
			dbPoolOpen.WithLabelValues(name, "in_use").Set(float64(stats.InUse))
			dbPoolOpen.WithLabelValues(name, "idle").Set(float64(stats.Idle))
			if delta := stats.WaitCount - previous.WaitCount; delta > 0 {
				dbPoolWaitTotal.WithLabelValues(name).Add(float64(delta))
			}
			if delta := stats.WaitDuration - previous.WaitDuration; delta > 0 {
				dbPoolWaitSecondsTotal.WithLabelValues(name).Add(delta.Seconds())
			}
			previous = stats
		}
	}
}

// Handler serves the merged exposition body.
//
// The optional shared token is the only access control. Prometheus usually
// scrapes from an internal network where the endpoint is already unreachable
// from the public internet, so the default stays open and a deployment that
// does expose it can set BLADE_METRICS_TOKEN.
func Handler(pythonMetricsURLs ...string) http.Handler {
	collector := NewPythonCollector(pythonMetricsURLs...)
	scrape := promhttp.HandlerFor(registry, promhttp.HandlerOpts{
		Registry:            registry,
		EnableOpenMetrics:   false,
		MaxRequestsInFlight: 4,
		ErrorHandling:       promhttp.ContinueOnError,
		// Compression is disabled deliberately. This handler renders into a
		// buffer that ServeMerged then appends the Python exposition to; a
		// compressed Go body followed by plaintext would leave
		// Content-Encoding: gzip advertising a stream that is not valid gzip,
		// and a scraper that asked for gzip (Prometheus does) would reject the
		// whole scrape. The merged body is served uncompressed; see
		// ServeMerged for why re-compressing is not worth it.
		DisableCompression: true,
	})
	token := strings.TrimSpace(os.Getenv(tokenEnvName))
	var merged http.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if token != "" && !tokenMatches(r, token) {
			w.Header().Set(headerWWWAuthenticate, `Bearer realm="metrics"`)
			http.Error(w, "metrics token required", http.StatusUnauthorized)
			return
		}
		ServeMerged(w, r, collector, scrape)
	})
	return merged
}

const (
	tokenEnvName          = "BLADE_METRICS_TOKEN"
	headerAuthorization   = "Authorization"
	headerWWWAuthenticate = "WWW-Authenticate"
)

// tokenMatches accepts the token as a bearer credential or as a ?token=
// parameter. Prometheus cannot set an arbitrary header on a scrape, but it can
// put a parameter in the target URL, so both spellings have to work.
func tokenMatches(r *http.Request, token string) bool {
	if value, ok := bearerToken(r.Header.Get(headerAuthorization)); ok && constantTimeEqual(value, token) {
		return true
	}
	return constantTimeEqual(r.URL.Query().Get("token"), token)
}

func bearerToken(header string) (string, bool) {
	prefix, value, found := strings.Cut(strings.TrimSpace(header), " ")
	if !found || !strings.EqualFold(prefix, "Bearer") {
		return "", false
	}
	value = strings.TrimSpace(value)
	return value, value != ""
}

// constantTimeEqual keeps a wrong guess from being narrowed down by timing.
func constantTimeEqual(a, b string) bool {
	if len(a) != len(b) {
		return false
	}
	var diff byte
	for i := 0; i < len(a); i++ {
		diff |= a[i] ^ b[i]
	}
	return diff == 0
}
