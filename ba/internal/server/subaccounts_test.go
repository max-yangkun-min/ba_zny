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
