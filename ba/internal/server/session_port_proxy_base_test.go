package server

import (
	"context"
	"encoding/base64"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"
)

func TestPortProxyDetectsViteBaseWithoutChangingSimpleApplications(t *testing.T) {
	var prefix string
	rootCalls, baseCalls := 0, 0
	fixture := newPortProxyFixture(t, func(w http.ResponseWriter, r *http.Request) {
		marker := "/api/preview/subject/"
		if !strings.HasPrefix(r.URL.Path, marker) {
			t.Error("not sent through BSS")
		}
		_, rest, _ := strings.Cut(strings.TrimPrefix(r.URL.Path, marker), "/")
		path := "/" + rest
		if path == "/" {
			rootCalls++
			w.Header().Set("Location", prefix+"/")
			w.WriteHeader(http.StatusFound)
			return
		}
		if path == prefix+"/" || path == prefix+"/src.js" {
			baseCalls++
			w.Header().Set("Content-Type", "text/plain")
			_, _ = w.Write([]byte("vite application"))
			return
		}
		http.NotFound(w, r)
	})
	fixture.proxy.bss = func(context.Context, string) (string, string, string, error) {
		return fixture.upstream.URL, "subject", "node-token", nil
	}
	req := fixture.request(t, http.MethodGet, "", nil)
	prefix = "/proxy/owned/" + req.PathValue("port")
	if res := fixture.serve(req); res.Code != 200 {
		t.Fatalf("root status=%d body=%s", res.Code, res.Body)
	}
	req = fixture.request(t, http.MethodGet, "src.js", nil)
	if res := fixture.serve(req); res.Code != 200 {
		t.Fatalf("module status=%d body=%s", res.Code, res.Body)
	}
	if rootCalls != 1 || baseCalls != 2 {
		t.Fatalf("unnecessary retries root=%d base=%d", rootCalls, baseCalls)
	}
	fixture.proxy.baseMu.Lock()
	for key, mode := range fixture.proxy.baseModes {
		mode.until = time.Now().Add(-time.Minute)
		fixture.proxy.baseModes[key] = mode
	}
	fixture.proxy.baseMu.Unlock()
	if res := fixture.serve(fixture.request(t, http.MethodGet, "src.js", nil)); res.Code != 200 {
		t.Fatalf("live module after cache expiry: status=%d", res.Code)
	}
}
func TestPortProxyApplicationQueryKeepsHMRTokenButRemovesPlatformSecrets(t *testing.T) {
	fixture := newPortProxyFixture(t, okHandler)
	jwt := func(payload string) string {
		return "eyJhbGciOiJSUzI1NiJ9." + base64.RawURLEncoding.EncodeToString([]byte(payload)) + ".signature"
	}
	for _, tc := range []struct {
		token string
		keep  bool
	}{
		{"vite-private-token", true}, {"platform-pat", false}, {"cookie-value", false}, {"sk-blade-other-secret", false},
		{jwt(`{"aud":"blade-os"}`), false}, {jwt(`{"aud":"my-application"}`), true},
	} {
		t.Run(fmt.Sprint(tc.keep, tc.token[:8]), func(t *testing.T) {
			req := fixture.request(t, http.MethodGet, "socket", nil)
			req.Header.Set("Cookie", "blade_token=cookie-value")
			req.URL.RawQuery = "token=" + url.QueryEscape(tc.token) + "&flag&mode=a%20b"
			got := fixture.proxy.applicationQuery(req, appVisitor{platformToken: "platform-pat"})
			parsed, _ := url.ParseQuery(got)
			if (parsed.Get("token") != "") != tc.keep {
				t.Fatalf("wrong query credential boundary keep=%v", tc.keep)
			}
			if !strings.Contains(got, "flag&mode=a%20b") {
				t.Fatal("application query encoding changed")
			}
		})
	}
}
func TestPortProxyDoesNotRetryMutatingApplicationRequests(t *testing.T) {
	calls := 0
	fixture := newPortProxyFixture(t, func(w http.ResponseWriter, r *http.Request) {
		calls++
		w.Header().Set("Location", r.URL.Path)
		w.WriteHeader(302)
	})
	fixture.proxy.bss = func(context.Context, string) (string, string, string, error) {
		return fixture.upstream.URL, "subject", "node-token", nil
	}
	res := fixture.serve(fixture.request(t, http.MethodPost, "save", strings.NewReader("data")))
	if res.Code != 302 || calls != 1 {
		t.Fatalf("mutating request retried: status=%d calls=%d", res.Code, calls)
	}
}
func TestPortProxySimpleApplicationUsesOneRequest(t *testing.T) {
	calls := 0
	fixture := newPortProxyFixture(t, func(w http.ResponseWriter, r *http.Request) { calls++; _, _ = w.Write([]byte("simple")) })
	fixture.proxy.bss = func(context.Context, string) (string, string, string, error) {
		return fixture.upstream.URL, "subject", "node-token", nil
	}
	if res := fixture.serve(fixture.request(t, http.MethodGet, "index.html", nil)); res.Code != 200 || calls != 1 {
		t.Fatalf("simple app status=%d calls=%d", res.Code, calls)
	}
}
