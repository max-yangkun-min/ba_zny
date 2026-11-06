package server

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
)

func TestSubaccountsUseVerifiedCallerAndFixedOAuthPath(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer parent-pat" || r.URL.Path != "/api/v1/subaccounts/child/credential" || r.Method != "POST" {
			t.Errorf("unexpected upstream: %s %s", r.Method, r.URL.Path)
		}
		if r.Header.Get("Cookie") != "" {
			t.Error("forwarded browser cookie")
		}
		body, _ := io.ReadAll(r.Body)
		if string(body) != "{}" {
			t.Errorf("body %q", body)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"access_token":"child-pat"}`))
	}))
	defer upstream.Close()
	client, _ := auth.NewClient(upstream.URL, upstream.Client(), 0)
	resolver := &stubResolver{credential: auth.Credential{Token: "parent-pat", Source: auth.BearerSource}}
	client.UseIdentityResolver(resolver)
	handler := subaccountsHandler(client, upstream.URL)
	r := httptest.NewRequest("POST", "/api/auth/subaccounts/child/credential", strings.NewReader("{}"))
	r.SetPathValue("account_id", "child")
	r.Header.Set("Cookie", "wrong-user")
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, r)
	if w.Code != 200 || w.Header().Get("Cache-Control") != "no-store" || !strings.Contains(w.Body.String(), "child-pat") {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	resolver.err = auth.ErrUnauthorized
	w = httptest.NewRecorder()
	handler.ServeHTTP(w, r)
	if w.Code != 401 {
		t.Fatalf("unauthenticated request returned %d", w.Code)
	}
}

// OAuth deployments without the endpoint can serve the SPA fallback with HTTP 200.
func TestSubaccountsRejectHTMLSuccessFromOAuth(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte(`<!doctype html><html><head><title>Blade Auth</title></head><body>private-upstream-marker</body></html>`))
	}))
	defer upstream.Close()
	client, _ := auth.NewClient(upstream.URL, upstream.Client(), 0)
	client.UseIdentityResolver(&stubResolver{credential: auth.Credential{Token: "parent-pat", Source: auth.BearerSource}})
	handler := subaccountsHandler(client, upstream.URL)
	request := httptest.NewRequest("GET", subaccountsPath, nil)
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusBadGateway {
		t.Fatalf("HTML success must not masquerade as account JSON: %d %s", response.Code, response.Body.String())
	}
	if strings.Contains(response.Body.String(), "private-upstream-marker") || strings.Contains(response.Body.String(), "<html>") {
		t.Fatalf("upstream page leaked: %s", response.Body.String())
	}
	if response.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("error must not be cached")
	}
}
