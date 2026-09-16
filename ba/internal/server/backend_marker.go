package server

import (
	"net/http"

	"github.com/blade-hq/blade-agent/ba/internal/metrics"
)

// Requests reaching a deployment are answered by two implementations during the
// Go migration: this gateway and the Python FastAPI app behind it. backendHeader
// reports which one produced the response, so a client or an operator reading a
// response no longer has to infer it from the route table.
const (
	backendHeader = "X-Blade-Backend"
	backendGo     = "go"
)

// markBackend stamps the gateway's own name at the outer boundary, covering
// every locally produced response including routing errors and admission
// rejections. Proxied responses drop it again in serveUpstream.
func markBackend(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set(backendHeader, backendGo)
		next.ServeHTTP(w, r)
	})
}

// serveUpstream hands the request to a reverse proxy after removing the local
// mark. ReverseProxy copies upstream headers with Add, so keeping the gateway's
// value would emit two backends for a response the upstream actually produced.
//
// This is the single choke point for every request the gateway passes to
// Python, so it is also where the forwarded-request metric is recorded. A
// deployment running a mixed-version migration reads this series against
// blade_agent_go_http_requests_total to see how much traffic each
// implementation still answers.
func serveUpstream(proxy http.Handler, w http.ResponseWriter, r *http.Request) {
	w.Header().Del(backendHeader)
	recorder := &upstreamStatusRecorder{ResponseWriter: w}
	proxy.ServeHTTP(recorder, r)
	metrics.ObserveUpstream(metrics.RouteLabel(r), metrics.MethodLabel(r.Method), recorder.statusOrOK())
}

// upstreamStatusRecorder observes the proxied status without altering the
// response. WebSocket upgrades reach here too, so Flush and Unwrap stay
// reachable.
type upstreamStatusRecorder struct {
	http.ResponseWriter
	status int
}

func (r *upstreamStatusRecorder) WriteHeader(status int) {
	if r.status == 0 {
		r.status = status
	}
	r.ResponseWriter.WriteHeader(status)
}

func (r *upstreamStatusRecorder) Write(data []byte) (int, error) {
	if r.status == 0 {
		r.status = http.StatusOK
	}
	return r.ResponseWriter.Write(data)
}

func (r *upstreamStatusRecorder) statusOrOK() int {
	if r.status == 0 {
		return http.StatusOK
	}
	return r.status
}

func (r *upstreamStatusRecorder) Flush() {
	if flusher, ok := r.ResponseWriter.(http.Flusher); ok {
		flusher.Flush()
	}
}

func (r *upstreamStatusRecorder) Unwrap() http.ResponseWriter { return r.ResponseWriter }

// upstreamHandler is serveUpstream as a standalone handler, for route entries
// that are wired directly to a proxy.
func upstreamHandler(proxy http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		serveUpstream(proxy, w, r)
	})
}
