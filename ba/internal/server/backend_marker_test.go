package server

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

// A response the gateway produces itself reports the Go implementation, even
// when it is a routing error rather than a migrated handler.
func TestMarkBackendStampsLocallyServedResponses(t *testing.T) {
	handler := markBackend(gatewayCORS(routerWithRoutes(cloneRoutes(routes), nil)))
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/unknown-route", nil))

	if got := response.Header().Values(backendHeader); len(got) != 1 || got[0] != backendGo {
		t.Fatalf("backend header = %v, want [%s]", got, backendGo)
	}
}

// A proxied response must report the upstream that produced it, exactly once:
// ReverseProxy copies upstream headers with Add, so the local mark has to be
// gone before the copy happens.
func TestMarkBackendYieldsToProxiedUpstream(t *testing.T) {
	python := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set(backendHeader, "python")
		w.WriteHeader(http.StatusOK)
	}))
	defer python.Close()
	proxy, _, err := fallbackTarget(python.URL, "18020")
	if err != nil {
		t.Fatal(err)
	}

	handler := markBackend(gatewayCORS(routerWithRoutes(cloneRoutes(routes), proxy)))
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/version", nil))

	if got := response.Header().Values(backendHeader); len(got) != 1 || got[0] != "python" {
		t.Fatalf("backend header = %v, want [python]", got)
	}
}
