package server

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestPortProxyBSSPlacementAndCredentials(t *testing.T) {
	for _, appAuth := range []bool{false, true} {
		t.Run(fmt.Sprint(appAuth), func(t *testing.T) {
			fixture := newPortProxyFixture(t, func(http.ResponseWriter, *http.Request) { t.Error("local port used") })
			bss := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if !strings.HasPrefix(r.URL.Path, "/api/preview/oauth-subject/") || !strings.HasSuffix(r.URL.Path, "/nested/index.html") || r.URL.RawQuery != "mode=dev" {
					t.Errorf("unexpected target %s", r.URL)
				}
				if r.Header.Get("Authorization") != "Bearer node-secret" || r.Header.Get("Cookie") != "app_session=keep" {
					t.Error("incorrect credential boundary")
				}
				want := ""
				if appAuth {
					want = "Bearer application-secret"
				}
				if r.Header.Get("X-Blade-Preview-Authorization") != want {
					t.Error("application authentication changed or spoof accepted")
				}
				w.Header().Set("Content-Type", "text/plain")
				_, _ = w.Write([]byte("remote"))
			}))
			defer bss.Close()
			fixture.proxy.bss = func(_ context.Context, user string) (string, string, string, error) {
				if user != "user-1" {
					t.Errorf("unexpected user %s", user)
				}
				return bss.URL, "oauth-subject", "node-secret", nil
			}
			req := fixture.request(t, http.MethodGet, "nested/index.html", nil)
			req.URL.RawQuery = "token=platform-pat&mode=dev"
			req.Header.Set("Cookie", "blade_token=cookie-value; app_session=keep")
			req.Header.Set("X-Blade-Preview-Authorization", "spoof")
			if appAuth {
				req.Header.Set("Authorization", "Bearer application-secret")
				req.URL.RawQuery = "token=cookie-value&mode=dev"
			}
			res := fixture.serve(req)
			if res.Code != http.StatusOK || res.Body.String() != "remote" {
				t.Fatalf("status=%d body=%s", res.Code, res.Body)
			}
		})
	}
}

func TestPortProxyBSSRejectsUnavailableOrInvalidPlacement(t *testing.T) {
	for _, subject := range []string{"", "..", "../another-user", "user/other"} {
		t.Run(subject, func(t *testing.T) {
			fixture := newPortProxyFixture(t, func(http.ResponseWriter, *http.Request) { t.Error("unsafe local fallback") })
			fixture.proxy.bss = func(context.Context, string) (string, string, string, error) {
				return fixture.upstream.URL, subject, "secret", nil
			}
			if code := fixture.serve(fixture.request(t, http.MethodGet, "index.html", nil)).Code; code != http.StatusServiceUnavailable {
				t.Fatalf("status=%d", code)
			}
		})
	}
}

func TestBSSHTTPSProxyUsesDedicatedVerifiedTransport(t *testing.T) {
	for _, trusted := range []bool{false, true} {
		t.Run(fmt.Sprint(trusted), func(t *testing.T) {
			fixture := newPortProxyFixture(t, func(http.ResponseWriter, *http.Request) { t.Error("local preview used") })
			bss := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Authorization") != "Bearer node-secret" {
					t.Error("node identity lost")
				}
				w.Header().Set("Content-Type", "text/plain")
				_, _ = w.Write([]byte("verified remote"))
			}))
			defer bss.Close()
			fixture.proxy.bss = func(context.Context, string) (string, string, string, error) {
				return bss.URL, "oauth-subject", "node-secret", nil
			}
			if fixture.proxy.bssTransport.Proxy != nil {
				t.Fatal("HTTPS panel inherits environment proxy")
			}
			if trusted {
				fixture.proxy.bssTransport.TLSClientConfig = bss.Client().Transport.(*http.Transport).TLSClientConfig.Clone()
			}
			response := fixture.serve(fixture.request(t, http.MethodGet, "index.html", nil))
			if trusted && (response.Code != 200 || response.Body.String() != "verified remote") {
				t.Fatalf("dedicated HTTPS transport not used: %d %s", response.Code, response.Body)
			}
			if !trusted && response.Code != 502 {
				t.Fatalf("unknown panel CA accepted: %d", response.Code)
			}
		})
	}
}
