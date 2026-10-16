package server

import (
	"net/http"

	"github.com/blade-hq/blade-agent/ba/internal/metrics"
)

const (
	backendHeader = "X-Blade-Backend"
	backendGo     = "go"
)

func markBackend(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set(backendHeader, backendGo)
		next.ServeHTTP(w, r)
	})
}

func serveUpstream(proxy http.Handler, w http.ResponseWriter, r *http.Request) {
	w.Header().Del(backendHeader)
	recorder := &upstreamStatusRecorder{ResponseWriter: w}
	proxy.ServeHTTP(recorder, r)
	metrics.ObserveUpstream(metrics.RouteLabel(r), metrics.MethodLabel(r.Method), recorder.statusOrOK())
}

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
