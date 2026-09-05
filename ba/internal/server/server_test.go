package server

import (
	"net/http"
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

func TestRouterRedirectsGoRouteTrailingSlash(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/api/sessions/s1/extra_info/?x=1", nil)
	resp := httptest.NewRecorder()
	router(nil).ServeHTTP(resp, req)
	if resp.Code != http.StatusTemporaryRedirect {
		t.Fatalf("status=%d body=%s", resp.Code, resp.Body.String())
	}
	if got, want := resp.Header().Get("Location"), "/api/sessions/s1/extra_info?x=1"; got != want {
		t.Fatalf("location=%q want %q", got, want)
	}
}

func TestRouterDoesNotRedirectUnknownTrailingSlash(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/api/unknown/", nil)
	resp := httptest.NewRecorder()
	router(nil).ServeHTTP(resp, req)
	if resp.Code != http.StatusNotFound {
		t.Fatalf("status=%d body=%s", resp.Code, resp.Body.String())
	}
}

func TestFallbackTargetUsesFallbackForAuthDelegation(t *testing.T) {
	proxy, authURL, err := fallbackTarget("https://python.example:18443/dev/?token=ignored#fragment", "18020")
	if err != nil || proxy == nil {
		t.Fatalf("proxy=%v err=%v", proxy, err)
	}
	if authURL != "https://python.example:18443" {
		t.Fatalf("auth URL=%q", authURL)
	}
}

func TestFallbackTargetDefaultsToInternalPort(t *testing.T) {
	proxy, authURL, err := fallbackTarget("", "19123")
	if err != nil || proxy != nil || authURL != "http://127.0.0.1:19123" {
		t.Fatalf("proxy=%v authURL=%q err=%v", proxy, authURL, err)
	}
}
