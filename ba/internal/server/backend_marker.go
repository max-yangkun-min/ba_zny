package server

import "net/http"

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
func serveUpstream(proxy http.Handler, w http.ResponseWriter, r *http.Request) {
	w.Header().Del(backendHeader)
	proxy.ServeHTTP(w, r)
}

// upstreamHandler is serveUpstream as a standalone handler, for route entries
// that are wired directly to a proxy.
func upstreamHandler(proxy http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		serveUpstream(proxy, w, r)
	})
}
