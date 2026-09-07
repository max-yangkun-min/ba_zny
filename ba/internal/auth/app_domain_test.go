package auth

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestClientAuthenticationStripsAppOriginCookie(t *testing.T) {
	t.Setenv("BLADE_APP_DOMAIN", "apps.example.com")
	t.Setenv("BLADE_PUBLISHED_APP_DOMAIN", "")
	var gotAuth, gotCookie string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotCookie = r.Header.Get("Cookie")
		_, _ = w.Write([]byte(`{"user_id":"u1"}`))
	}))
	defer upstream.Close()

	client, err := NewClient(upstream.URL, upstream.Client(), 0)
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodGet, "https://agent.example.com/api/search", nil)
	req.Header.Set("Origin", "https://preview.apps.example.com")
	req.Header.Set("Authorization", "Bearer u1")
	req.Header.Set("Cookie", "session=platform")
	if _, err := client.UserID(context.Background(), req); err != nil {
		t.Fatal(err)
	}
	if gotAuth != "Bearer u1" || gotCookie != "" {
		t.Fatalf("upstream credentials auth=%q cookie=%q", gotAuth, gotCookie)
	}
	if req.Header.Get("Cookie") != "session=platform" {
		t.Fatal("client authentication mutated the caller request")
	}
}

func TestWithoutAppDomainCookiesStripsOnlyAmbientCookie(t *testing.T) {
	t.Setenv("BLADE_APP_DOMAIN", "https://apps.example.com:8443")
	t.Setenv("BLADE_PUBLISHED_APP_DOMAIN", "")

	req := httptest.NewRequest(http.MethodGet, "https://agent.example.com/api/search", nil)
	req.Header.Set("Origin", "https://preview.apps.example.com:8443")
	req.Header.Set("Authorization", "Bearer token")
	req.Header.Set("Cookie", "session=platform")

	got := WithoutAppDomainCookies(req)
	if got == req {
		t.Fatal("app-origin request should be cloned before removing cookies")
	}
	if got.Header.Get("Cookie") != "" {
		t.Fatalf("cookie = %q, want it removed", got.Header.Get("Cookie"))
	}
	if got.Header.Get("Authorization") != "Bearer token" {
		t.Fatalf("authorization = %q, want bearer token preserved", got.Header.Get("Authorization"))
	}
	if req.Header.Get("Cookie") != "session=platform" {
		t.Fatal("original request was mutated")
	}
}

func TestWithoutAppDomainCookiesLeavesNonPlatformTargetsUntouched(t *testing.T) {
	t.Setenv("BLADE_APP_DOMAIN", "apps.example.com")
	t.Setenv("BLADE_PUBLISHED_APP_DOMAIN", "published.example")

	tests := []struct {
		name       string
		origin     string
		targetHost string
	}{
		{name: "target app host", origin: "https://x.apps.example.com", targetHost: "y.apps.example.com"},
		{name: "preview apex", origin: "https://apps.example.com", targetHost: "agent.example.com"},
		{name: "published apex", origin: "https://published.example", targetHost: "agent.example.com"},
		{name: "no origin", origin: "", targetHost: "agent.example.com"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, "https://"+tt.targetHost+"/api/search", nil)
			req.Header.Set("Origin", tt.origin)
			req.Header.Set("Cookie", "session=platform")
			got := WithoutAppDomainCookies(req)
			if got != req {
				t.Fatal("request should not be cloned when target is not the platform")
			}
			if got.Header.Get("Cookie") != "session=platform" {
				t.Fatalf("cookie = %q, want it preserved", got.Header.Get("Cookie"))
			}
		})
	}
}

func TestWithoutAppDomainCookiesRecognizesPublishedSubdomain(t *testing.T) {
	t.Setenv("BLADE_APP_DOMAIN", "")
	t.Setenv("BLADE_PUBLISHED_APP_DOMAIN", "https://apps.example.com")

	req := httptest.NewRequest(http.MethodGet, "https://agent.example.com/api/search", nil)
	req.Header.Set("Origin", "https://my-app.apps.example.com")
	req.Header.Set("Cookie", "session=platform")
	got := WithoutAppDomainCookies(req)
	if got.Header.Get("Cookie") != "" {
		t.Fatalf("published app cookie = %q, want it removed", got.Header.Get("Cookie"))
	}
}

func TestConfiguredDomainHostRejectsUnsupportedOrEmptyValues(t *testing.T) {
	for _, value := range []string{
		"ftp://apps.example.com",
		"...",
		"apps.example.com:0",
		"apps.example.com:65536",
	} {
		if got := configuredDomainHost(value); got != "" {
			t.Errorf("configuredDomainHost(%q) = %q, want empty", value, got)
		}
	}
	if got := configuredDomainHost(" HTTPS://Apps.Example.com:8443/ "); got != "apps.example.com" {
		t.Fatalf("configuredDomainHost normalized value = %q", got)
	}
}
