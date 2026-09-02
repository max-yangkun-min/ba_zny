package server

import (
	"net/http/httptest"
	"strings"
	"testing"
)

func TestRouterReturnsJSON404(t *testing.T) {
	r := httptest.NewRecorder()
	req := httptest.NewRequest("GET", "/anything", nil)
	router(nil).ServeHTTP(r, req)
	if r.Code != 404 || !strings.Contains(r.Header().Get("Content-Type"), "application/json") || !strings.Contains(r.Body.String(), "route not found") {
		t.Fatalf("unexpected response: %d %s %q", r.Code, r.Header().Get("Content-Type"), r.Body.String())
	}
}
