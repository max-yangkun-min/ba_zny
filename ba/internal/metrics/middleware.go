package metrics

import (
	"bufio"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// Middleware records request count, duration and transfer sizes.
//
// It is installed at the outermost boundary of the gateway so every request is
// counted once, including the ones answered locally (Go-owned routes, 404s and
// the metrics endpoint itself) and the ones forwarded to Python. Counting at
// the routing layer instead would leave the forwarded requests visible only in
// Python's own metrics, and a request that never reaches Python — a 404 or a
// 429 from admission — would disappear from both.
func Middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		route := RouteLabel(r)
		method := MethodLabel(r.Method)
		httpInFlight.Inc()
		started := time.Now()
		webSocketUpgrade := strings.EqualFold(r.Header.Get("Upgrade"), "websocket")
		recorder := &statusRecorder{ResponseWriter: w, webSocketUpgrade: webSocketUpgrade}
		defer func() {
			httpInFlight.Dec()
			status := recorder.statusOrOK()
			httpRequestsTotal.WithLabelValues(route, method, strconv.Itoa(status)).Inc()
			if webSocketUpgrade && status == http.StatusSwitchingProtocols {
				webSocketConnectionDuration.WithLabelValues(route).Observe(time.Since(started).Seconds())
			} else {
				httpRequestDuration.WithLabelValues(route, method).Observe(time.Since(started).Seconds())
			}
			if size := RequestSizeBytes(r); size > 0 {
				httpRequestSize.WithLabelValues(route, method).Observe(float64(size))
			}
			if recorder.written > 0 {
				httpResponseSize.WithLabelValues(route, method).Observe(float64(recorder.written))
			}
		}()
		next.ServeHTTP(recorder, r)
	})
}

// knownMethods is the fixed set of method label values.
//
// The HTTP grammar allows any token as a method, and this middleware runs
// before authentication, so a caller can send an unlimited number of distinct
// extension methods. Using r.Method directly as a label would create a
// permanent series per token per route in four vectors — an unauthenticated
// request stream could exhaust the gateway's memory. Anything outside the
// standard set is reported as "other".
var knownMethods = map[string]bool{
	http.MethodGet:     true,
	http.MethodHead:    true,
	http.MethodPost:    true,
	http.MethodPut:     true,
	http.MethodPatch:   true,
	http.MethodDelete:  true,
	http.MethodOptions: true,
	http.MethodConnect: true,
	http.MethodTrace:   true,
}

// MethodLabel reduces a request method to a bounded label value.
func MethodLabel(method string) string {
	if knownMethods[method] {
		return method
	}
	if method == "" {
		return "unknown"
	}
	return "other"
}

// RouteLabel reduces a request path to a bounded label value.
//
// A raw path is unusable as a label: session ids, file names and port numbers
// are unbounded, so one series per value would grow the gateway's memory
// without limit and make the metric impossible to aggregate. The families here
// mirror Python's http_admission.request_route_family so a Grafana panel can
// group both layers by the same value; the Go-only families cover paths Python
// never sees the same way.
func RouteLabel(r *http.Request) string {
	path := strings.Trim(r.URL.Path, "/")
	if path == "" {
		return "root"
	}
	parts := strings.Split(path, "/")
	// WebSocket upgrades to sandbox preview ports share a single family: the
	// session id and port in the path are per-connection, not per-route.
	if len(parts) >= 1 && parts[0] == "proxy" {
		return "sandbox-port-proxy"
	}
	if len(parts) >= 1 && parts[0] == "socket.io" {
		return "socketio"
	}
	if len(parts) >= 4 && parts[0] == "api" && parts[1] == "sessions" {
		action := parts[3]
		switch action {
		case "app-cli", "ls", "stop", "background-tasks":
			return action
		case "files", "serve", "upload", "export":
			return "workspace-transfer"
		case "app-mirror", "browser":
			if len(parts) >= 5 && parts[4] == "health" {
				return action + "-health"
			}
		}
		return "sessions"
	}
	if len(parts) >= 2 && parts[0] == "api" {
		switch parts[1] {
		case "observability", "search", "sessions", "agent-board", "auth",
			"version", "chat-groups", "projects", "daemon", "scheduled-tasks":
			return parts[1]
		}
		return "api-other"
	}
	if len(parts) == 1 {
		// Static assets and the SPA fallback are one family: both are the
		// frontend bundle and both are answered by the same handler. The
		// observability family name matches Python's request_route_family so a
		// panel can group both layers by the same value.
		switch parts[0] {
		case "metrics":
			return "observability"
		case "health", "healthz", "readyz":
			return parts[0]
		}
	}
	if len(parts) >= 1 && parts[0] == "app-proxy" {
		return "published-app-proxy"
	}
	// Anything unmatched is one family. A published app or a static asset path
	// would otherwise create a series per URL.
	return "static"
}

// statusRecorder observes the status code and byte count of a response.
//
// http.ResponseWriter has no way to read back what was written, and the status
// is only known once the handler writes it. Wrapping is the only way to label
// by status without changing every handler's signature.
type statusRecorder struct {
	http.ResponseWriter
	status           int
	written          int
	webSocketUpgrade bool
}

func (r *statusRecorder) WriteHeader(status int) {
	if r.status == 0 {
		r.status = status
	}
	r.ResponseWriter.WriteHeader(status)
}

func (r *statusRecorder) Write(data []byte) (int, error) {
	if r.status == 0 {
		r.status = http.StatusOK
	}
	written, err := r.ResponseWriter.Write(data)
	r.written += written
	return written, err
}

func (r *statusRecorder) statusOrOK() int {
	if r.status == 0 {
		return http.StatusOK
	}
	return r.status
}

// Flush and Hijack must pass through: the gateway proxies WebSocket upgrades,
// and a wrapper that hides these interfaces turns a working connection into a
// 500. http.NewResponseController in the proxy path needs them reachable.
func (r *statusRecorder) Flush() {
	if flusher, ok := r.ResponseWriter.(http.Flusher); ok {
		flusher.Flush()
	}
}

func (r *statusRecorder) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	conn, rw, err := http.NewResponseController(r.ResponseWriter).Hijack()
	if err == nil && r.status == 0 && r.webSocketUpgrade {
		r.status = http.StatusSwitchingProtocols
	}
	return conn, rw, err
}

func (r *statusRecorder) Unwrap() http.ResponseWriter { return r.ResponseWriter }
