package pack

import (
	"strings"
	"testing"
)

func TestHTTPRule(t *testing.T) {
	rule := HTTPRule{URL: "https://search.intra/api/*", Methods: []string{"GET"}, Headers: map[string]string{"Authorization": "Bearer {{secret:search_token}}"}}
	m := Manifest{Kind: "miniapp", Permissions: []string{"http"}, HTTP: []HTTPRule{rule}}
	if e := m.validateHTTP(); e != nil {
		t.Fatal(e)
	}
	for _, tc := range []struct {
		url, method string
		allowed     bool
	}{{"https://SEARCH.intra:443/api/search?q=x", "GET", true}, {"https://search.intra/api/search", "POST", false}, {"https://search.intra:444/api/search", "GET", false}, {"http://search.intra/api/search", "GET", false}, {"https://search.intra.evil/api/search", "GET", false}, {"https://search.intra/apix/search", "GET", false}} {
		u, e := ParseHTTPURL(tc.url)
		if e != nil || rule.Matches(tc.method, u) != tc.allowed {
			t.Fatal(tc, e)
		}
	}
	for _, raw := range []string{"http://x/a/../b", "http://x/a/%2e%2e/b", "http://x/a%2fb", "http://x/a%252fb", "http://user:pass@x/a", "file:///x", "http://x/#a"} {
		if _, e := ParseHTTPURL(raw); e == nil {
			t.Fatal(raw)
		}
	}
	m.Permissions = nil
	if e := m.validateHTTP(); e == nil {
		t.Fatal("missing permission")
	}
	if _, e := ResolveHTTPHeader(rule.Headers["Authorization"], nil); e == nil || !strings.Contains(e.Error(), "search_token") {
		t.Fatal(e)
	}
	if v, e := ResolveHTTPHeader(rule.Headers["Authorization"], map[string]string{"search_token": "token"}); e != nil || v != "Bearer token" {
		t.Fatal(v, e)
	}
	for _, key := range []string{"Cookie", "Host", "Proxy-Authorization", "X-Forwarded-For", "X-Real-IP"} {
		if AllowedHTTPHeader(key) {
			t.Fatal(key)
		}
	}
}

func TestHTTPReviewBoundaries(t *testing.T) {
	for _, raw := range []string{"https://host/a;x/b", "https://host/api/%2efoo", "https://host/api/%2Fdata", "https://host/api/%5cdata"} {
		if _, err := ParseHTTPURL(raw); err == nil {
			t.Fatal(raw)
		}
	}
	u, err := ParseHTTPURL("https://BÜCHER.example/api/search")
	if err != nil || u.Hostname() != "xn--bcher-kva.example" {
		t.Fatal(u, err)
	}
	rule := HTTPRule{URL: "https://xn--bcher-kva.example/api/*", Methods: []string{"GET"}}
	if !rule.Matches("GET", u) {
		t.Fatal("IDNA match")
	}
	for _, raw := range []string{"https://host*", "https://host/api;other/*"} {
		m := Manifest{Kind: "miniapp", Permissions: []string{"http"}, HTTP: []HTTPRule{{URL: raw, Methods: []string{"GET"}}}}
		if m.validateHTTP() == nil {
			t.Fatal(raw)
		}
	}
	for _, name := range []string{"X-HTTP-Method", "X-Method-Override", "X-Whatever", "Authorization", "Cookie"} {
		if AllowedHTTPHeader(name) {
			t.Fatal(name)
		}
	}
	for _, name := range []string{"Accept", "Accept-Language", "Content-Type"} {
		if !AllowedHTTPHeader(name) {
			t.Fatal(name)
		}
	}
	origins := SecretOrigins([]HTTPRule{{URL: "https://BÜCHER.example/api/*", Headers: map[string]string{"Authorization": "Bearer {{secret:token}}"}}, {URL: "https://xn--bcher-kva.example:443/other/*", Headers: map[string]string{"X-Api-Key": "{{secret:token}}"}}}, "token")
	if len(origins) != 1 || origins[0] != "https://xn--bcher-kva.example:443" {
		t.Fatal(origins)
	}
}

func TestSensitiveHTTPHeadersRequireOnlySecretPlaceholders(t *testing.T) {
	for _, name := range []string{"Authorization", "X-Api-Key", "Cookie", "X-Auth", "X-Token", "X-Secret", "X-Custom-Key"} {
		for _, value := range []string{"literal-token", "Bearer literal-token {{secret:token}}", "Bearer {{secret:token}}literal"} {
			m := Manifest{Kind: "miniapp", Permissions: []string{"http"}, HTTP: []HTTPRule{{URL: "https://service.intra/*", Methods: []string{"GET"}, Headers: map[string]string{name: value}}}}
			if err := m.validateHTTP(); err == nil || !strings.Contains(err.Error(), "敏感请求头") {
				t.Fatal(name, value, err)
			}
		}
	}
	for _, header := range []struct{ name, value string }{{"Authorization", "Bearer {{secret:token}}"}, {"Authorization", "bearer {{secret:token}}"}, {"X-Api-Key", "{{secret:token}}"}} {
		m := Manifest{Kind: "miniapp", Permissions: []string{"http"}, HTTP: []HTTPRule{{URL: "https://service.intra/*", Methods: []string{"GET"}, Headers: map[string]string{header.name: header.value}}}}
		if err := m.validateHTTP(); err != nil {
			t.Fatal(err)
		}
	}
}
func TestWholeSiteHTTPMatchesEmptyPath(t *testing.T) {
	r := HTTPRule{URL: "https://service.intra/*", Methods: []string{"GET"}}
	for _, raw := range []string{"https://service.intra", "https://service.intra/", "https://service.intra/data"} {
		u, err := ParseHTTPURL(raw)
		if err != nil || !r.Matches("GET", u) {
			t.Fatal(raw, err)
		}
	}
}
