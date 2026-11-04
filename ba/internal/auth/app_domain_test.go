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
	req.Header.Set("Origin", "https://3000-s1-test.apps.example.com")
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
	req.Header.Set("Origin", "https://3000-s1-test.apps.example.com:8443")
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
		{name: "target app host", origin: "https://3000-s1-test.apps.example.com", targetHost: "my-app-k3m9x2ab.apps.example.com"},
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
	req.Header.Set("Origin", "https://my-app-k3m9x2ab.apps.example.com")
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

// TestIsAppHostWhenPlatformSharesTheAppDomain covers the 2026-09-20 regression:
// with BLADE_APP_DOMAIN set to the environment root domain, every fixed
// platform service subdomain was classified as a user application, so the
// platform lost its own login endpoints.  Only hostnames shaped like a sandbox
// preview or a published app are applications.
func TestIsAppHostWhenPlatformSharesTheAppDomain(t *testing.T) {
	t.Setenv("BLADE_APP_DOMAIN", "https://dev003.example.com")
	t.Setenv("BLADE_PUBLISHED_APP_DOMAIN", "")

	for _, host := range []string{
		"agent.dev003.example.com",
		"os.dev003.example.com",
		"hub.dev003.example.com",
		"oauth.dev003.example.com",
		"gitea.dev003.example.com",
		"llm.dev003.example.com",
		"dev003.example.com",
	} {
		if isAppHost(host) {
			t.Errorf("isAppHost(%q) = true, want platform host", host)
		}
	}
	for _, host := range []string{
		"21070-2026-0920-0717-abc-test.dev003.example.com",
		"app-chronometer-0tle0pkc.dev003.example.com",
		"0tle0pkc.dev003.example.com",
	} {
		if !isAppHost(host) {
			t.Errorf("isAppHost(%q) = false, want application host", host)
		}
	}
}

// TestPlatformStagingHostIsNotASandbox pins that a "-test" suffix alone does
// not make a host an application: a sandbox label carries the port too, so a
// platform staging host such as agent-test stays a platform host.
func TestPlatformStagingHostIsNotASandbox(t *testing.T) {
	t.Setenv("BLADE_APP_DOMAIN", "https://dev003.example.com")
	t.Setenv("BLADE_PUBLISHED_APP_DOMAIN", "")
	for _, host := range []string{
		"agent-test.dev003.example.com",
		"hub-test.dev003.example.com",
		"test.dev003.example.com",
		"99999-s1-test.dev003.example.com",
	} {
		if isAppHost(host) {
			t.Errorf("isAppHost(%q) = true, want platform host", host)
		}
	}
	for _, host := range []string{
		"21070-s1-test.dev003.example.com",
		"1-s1-test.dev003.example.com",
	} {
		if !isAppHost(host) {
			t.Errorf("isAppHost(%q) = false, want application host", host)
		}
	}
}

func TestIsAppHostMatchesTheLeftmostLabel(t *testing.T) {
	t.Setenv("BLADE_APP_DOMAIN", "example.com")
	t.Setenv("BLADE_PUBLISHED_APP_DOMAIN", "")
	if !isAppHost("3000-s1-test.staging.example.com") {
		t.Error("a sandbox label below an extra level is still an application host")
	}
	if isAppHost("agent.staging.example.com") {
		t.Error("a platform label below an extra level is not an application host")
	}
	if isAppHost("3000-s1-test.other.test") {
		t.Error("an app-shaped label outside the configured domain is not an app host")
	}
}

func TestRootPreviewOriginDoesNotBorrowPlatformCookie(t *testing.T) {
	t.Setenv("BLADE_APP_DOMAIN", "")
	for _, target := range []string{"localhost:8020", "localhost:21000"} {
		r := httptest.NewRequest("GET", "http://"+target+"/api/me", nil)
		r.Header.Set("Origin", "http://localhost:21000")
		r.Header.Set("Cookie", "blade_token=private")
		r.Header.Set("Authorization", "Bearer explicit")
		result := WithoutAppDomainCookies(r)
		if target == "localhost:8020" && result.Header.Get("Cookie") != "" {
			t.Fatal("root preview borrowed platform cookie")
		}
		if target == "localhost:21000" && result.Header.Get("Cookie") == "" {
			t.Fatal("same-preview request lost login")
		}
		if result.Header.Get("Authorization") != "Bearer explicit" {
			t.Fatal("explicit authorization changed")
		}
	}
}

func TestWithoutAppDomainCookiesStripsCrossSiteSubresource(t *testing.T) {
	t.Setenv("BLADE_APP_DOMAIN", "")
	t.Setenv("BLADE_PUBLISHED_APP_DOMAIN", "")
	cases := []struct {
		method, site, mode string
		strip              bool
	}{
		{http.MethodGet, "cross-site", "cors", true},
		{http.MethodGet, "same-site", "cors", true},
		{http.MethodGet, "cross-site", "websocket", true},
		{http.MethodPost, "cross-site", "navigate", true},
		{http.MethodGet, "cross-site", "navigate", false},
		{http.MethodPost, "same-origin", "navigate", false},
		{http.MethodGet, "none", "navigate", false},
		{http.MethodPost, "", "", false},
	}
	for _, tc := range cases {
		req := httptest.NewRequest(tc.method, "https://agent.example.com/api/sessions", nil)
		req.Header.Set("Cookie", "session=platform")
		req.Header.Set("Authorization", "Bearer token")
		if tc.site != "" {
			req.Header.Set("Sec-Fetch-Site", tc.site)
			req.Header.Set("Sec-Fetch-Mode", tc.mode)
		}
		got := WithoutAppDomainCookies(req)
		if stripped := got.Header.Get("Cookie") == ""; stripped != tc.strip {
			t.Fatalf("%s %s/%s stripped=%v, want %v", tc.method, tc.site, tc.mode, stripped, tc.strip)
		}
		if got.Header.Get("Authorization") != "Bearer token" || req.Header.Get("Cookie") == "" {
			t.Fatalf("%s/%s changed bearer or mutated the caller request", tc.site, tc.mode)
		}
	}
}

func TestWithoutAppDomainCookiesStripsNullOriginWebSocket(t *testing.T) {
	t.Setenv("BLADE_APP_DOMAIN", "")
	t.Setenv("BLADE_PUBLISHED_APP_DOMAIN", "")
	cases := []struct {
		origin, upgrade string
		strip           bool
	}{
		{"null", "websocket", true},
		{"null", "h2c, WebSocket", true},
		{"https://agent.example.com", "websocket", false},
		{"", "websocket", false},
		{"null", "", false},
	}
	for _, tc := range cases {
		req := httptest.NewRequest(http.MethodGet, "https://agent.example.com/socket.io/", nil)
		req.Header.Set("Cookie", "session=platform")
		if tc.origin != "" {
			req.Header.Set("Origin", tc.origin)
		}
		if tc.upgrade != "" {
			req.Header.Set("Upgrade", tc.upgrade)
		}
		if stripped := WithoutAppDomainCookies(req).Header.Get("Cookie") == ""; stripped != tc.strip {
			t.Fatalf("origin=%q upgrade=%q stripped=%v, want %v", tc.origin, tc.upgrade, stripped, tc.strip)
		}
	}
}
