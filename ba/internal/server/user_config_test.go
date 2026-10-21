package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
)

type stubResolver struct {
	credential auth.Credential
	err        error
	calls      atomic.Int32
}

func (s *stubResolver) ResolveUserID(ctx context.Context, r *http.Request, allowQuery bool) (string, error) {
	id, _, err := s.ResolveCredential(ctx, r, allowQuery)
	return id, err
}

func (s *stubResolver) ResolveCredential(
	_ context.Context, _ *http.Request, _ bool,
) (string, auth.Credential, error) {
	s.calls.Add(1)
	if s.err != nil {
		return "", auth.Credential{}, s.err
	}
	return "user-1", s.credential, nil
}

func userConfigFixture(
	t *testing.T, resolver auth.IdentityResolver, upstream http.HandlerFunc,
) (http.Handler, *atomic.Int32, func() string) {
	t.Helper()
	var calls atomic.Int32
	var seen atomic.Value
	seen.Store("")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		seen.Store(r.Header.Get("Authorization"))
		if r.URL.Path != userConfigUpstream {
			t.Errorf("upstream path = %q, want %q", r.URL.Path, userConfigUpstream)
		}
		upstream(w, r)
	}))
	t.Cleanup(server.Close)

	bridge := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("the Python bridge was consulted")
	}))
	t.Cleanup(bridge.Close)
	client, err := auth.NewClient(bridge.URL, bridge.Client(), 0)
	if err != nil {
		t.Fatal(err)
	}
	if resolver != nil {
		client.UseIdentityResolver(resolver)
	}
	handler := NewUserConfigHandler(client, server.URL).Handler()
	return handler, &calls, func() string { return seen.Load().(string) }
}

func getUserConfig(t *testing.T, handler http.Handler, key string) *httptest.ResponseRecorder {
	t.Helper()
	request := httptest.NewRequest(http.MethodGet, "/api/users/me/config/"+key, nil)
	request.SetPathValue("key", key)
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	return response
}

func respondJSON(body string) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(body))
	}
}

// A present key, an absent key and a key whose value is JSON null are three
// different answers. Python distinguishes them and so must this.
func TestUserConfigReturnsOneKey(t *testing.T) {
	resolver := &stubResolver{credential: auth.Credential{Token: "sk-blade-v3-abc", Source: auth.BearerSource}}
	handler, calls, _ := userConfigFixture(t, resolver,
		respondJSON(`{"version":1,"values":{"logos": {"light": "a.png"}, "empty": null},"assets":{}}`))

	for name, tc := range map[string]struct {
		key      string
		wantCode int
		wantBody string
	}{
		"object value":  {"logos", http.StatusOK, `{"key":"logos","value":{"light":"a.png"}}`},
		"null value":    {"empty", http.StatusOK, `{"key":"empty","value":null}`},
		"absent key":    {"missing", http.StatusNotFound, `{"detail":"User configuration key not found"}`},
		"key with dots": {"a.b", http.StatusNotFound, `{"detail":"User configuration key not found"}`},
	} {
		t.Run(name, func(t *testing.T) {
			response := getUserConfig(t, handler, tc.key)
			if response.Code != tc.wantCode {
				t.Fatalf("status = %d, want %d", response.Code, tc.wantCode)
			}
			if strings.TrimSpace(response.Body.String()) != tc.wantBody {
				t.Fatalf("body = %s, want %s", response.Body.String(), tc.wantBody)
			}
		})
	}
	if calls.Load() == 0 {
		t.Fatal("the upstream was never consulted")
	}
}

func TestOptionalLogoConfigDoesNotReportMissingAsError(t *testing.T) {
	resolver := &stubResolver{credential: auth.Credential{Token: "token", Source: auth.BearerSource}}
	handler, _, _ := userConfigFixture(t, resolver, respondJSON(`{"version":1,"values":{},"assets":{}}`))
	request := httptest.NewRequest(http.MethodGet, "/api/users/me/config/logos?optional=true", nil)
	request.SetPathValue("key", "logos")
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusOK || strings.TrimSpace(response.Body.String()) != `{"key":"logos","value":null}` {
		t.Fatalf("optional logo response = %d %s", response.Code, response.Body.String())
	}
	if ordinary := getUserConfig(t, handler, "logos"); ordinary.Code != http.StatusNotFound {
		t.Fatalf("ordinary missing key status = %d, want 404", ordinary.Code)
	}
}

// Every upstream outcome keeps the status Python produces. A slow provider and
// a broken one are deliberately different: 504 is retryable, 502 is not.
func TestUserConfigUpstreamFailureMapping(t *testing.T) {
	for name, tc := range map[string]struct {
		upstream   http.HandlerFunc
		wantStatus int
		wantDetail string
	}{
		"rejected": {
			func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusUnauthorized) },
			http.StatusBadGateway, "User configuration service rejected the request",
		},
		"upstream error": {
			func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusInternalServerError) },
			http.StatusBadGateway, "User configuration service rejected the request",
		},
		"not json": {
			func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("not json")) },
			http.StatusBadGateway, "Invalid user configuration response",
		},
		"not an object": {
			respondJSON(`["logos"]`),
			http.StatusBadGateway, "Invalid user configuration response",
		},
		"json null": {
			respondJSON(`null`),
			http.StatusBadGateway, "Invalid user configuration response",
		},
	} {
		t.Run(name, func(t *testing.T) {
			resolver := &stubResolver{credential: auth.Credential{Token: "sk-blade-v3-abc", Source: auth.BearerSource}}
			handler, _, _ := userConfigFixture(t, resolver, tc.upstream)
			response := getUserConfig(t, handler, "logos")
			if response.Code != tc.wantStatus {
				t.Fatalf("status = %d, want %d (body %s)", response.Code, tc.wantStatus, response.Body.String())
			}
			var payload struct {
				Detail string `json:"detail"`
			}
			if err := json.Unmarshal(response.Body.Bytes(), &payload); err != nil || payload.Detail != tc.wantDetail {
				t.Fatalf("detail = %q err = %v, want %q", payload.Detail, err, tc.wantDetail)
			}
		})
	}
}

// A provider that never answers is a timeout, not a transport failure.
func TestUserConfigTimeoutIsAGatewayTimeout(t *testing.T) {
	release := make(chan struct{})
	t.Cleanup(func() { close(release) })
	resolver := &stubResolver{credential: auth.Credential{Token: "sk-blade-v3-abc", Source: auth.BearerSource}}
	handler, _, _ := userConfigFixture(t, resolver, func(_ http.ResponseWriter, r *http.Request) {
		select {
		case <-release:
		case <-r.Context().Done():
		}
	})
	request := httptest.NewRequest(http.MethodGet, "/api/users/me/config/logos", nil)
	request.SetPathValue("key", "logos")
	ctx, cancel := context.WithTimeout(context.Background(), 150*time.Millisecond)
	defer cancel()
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request.WithContext(ctx))
	if response.Code != http.StatusGatewayTimeout {
		t.Fatalf("status = %d, want 504 (body %s)", response.Code, response.Body.String())
	}
}

// A caller that goes away gets no response at all, and the upstream request is
// released rather than left running.
func TestUserConfigCancellationStopsTheUpstreamCall(t *testing.T) {
	started := make(chan struct{})
	stopped := make(chan struct{})
	resolver := &stubResolver{credential: auth.Credential{Token: "sk-blade-v3-abc", Source: auth.BearerSource}}
	handler, _, _ := userConfigFixture(t, resolver, func(_ http.ResponseWriter, r *http.Request) {
		close(started)
		<-r.Context().Done()
		close(stopped)
	})
	ctx, cancel := context.WithCancel(context.Background())
	request := httptest.NewRequest(http.MethodGet, "/api/users/me/config/logos", nil)
	request.SetPathValue("key", "logos")
	response := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		handler.ServeHTTP(response, request.WithContext(ctx))
		close(done)
	}()
	<-started
	cancel()
	select {
	case <-stopped:
	case <-time.After(2 * time.Second):
		t.Fatal("the upstream request was not cancelled")
	}
	<-done
	if response.Body.Len() != 0 {
		t.Fatalf("a cancelled request still produced a body: %s", response.Body.String())
	}
}

// The credential that established identity is the one forwarded, whatever its
// source. A cookie session token is not rewritten into anything else.
func TestUserConfigForwardsTheSelectedCredential(t *testing.T) {
	for name, credential := range map[string]auth.Credential{
		"bearer": {Token: "sk-blade-v3-bearer", Source: auth.BearerSource},
		"cookie": {Token: "sk-blade-v3-web-cookie", Source: auth.CookieSource},
	} {
		t.Run(name, func(t *testing.T) {
			handler, _, seen := userConfigFixture(t, &stubResolver{credential: credential},
				respondJSON(`{"version":1,"values":{"logos": 1},"assets":{}}`))
			if code := getUserConfig(t, handler, "logos").Code; code != http.StatusOK {
				t.Fatalf("status = %d", code)
			}
			if want := "Bearer " + credential.Token; seen() != want {
				t.Fatalf("forwarded %q, want %q", seen(), want)
			}
		})
	}
}

// An authentication failure is rendered exactly as every other migrated route
// renders it, and the provider is never called.
func TestUserConfigAuthenticationFailure(t *testing.T) {
	resolver := &stubResolver{err: &auth.UpstreamError{
		Status: http.StatusTooManyRequests,
		Header: http.Header{"Retry-After": []string{"3"}},
		Detail: "too busy",
	}}
	handler, calls, _ := userConfigFixture(t, resolver, respondJSON(`{"version":1,"values":{},"assets":{}}`))
	response := getUserConfig(t, handler, "logos")
	if response.Code != http.StatusTooManyRequests || response.Header().Get("Retry-After") != "3" {
		t.Fatalf("status = %d headers = %v", response.Code, response.Header())
	}
	if !strings.Contains(response.Body.String(), "too busy") {
		t.Fatalf("body = %s", response.Body.String())
	}
	if calls.Load() != 0 {
		t.Fatal("the provider was called for an unauthenticated request")
	}
}

// The rollback path: with the local chain switched off, identity comes from the
// Python bridge and there is no credential to forward. The route must say so
// rather than call blade-oauth unauthenticated or answer an empty config.
func TestUserConfigWithoutALocalCredential(t *testing.T) {
	bridge := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"user_id":"from-python"}`))
	}))
	defer bridge.Close()
	client, err := auth.NewClient(bridge.URL, bridge.Client(), 0)
	if err != nil {
		t.Fatal(err)
	}
	var calls atomic.Int32
	provider := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		calls.Add(1)
	}))
	defer provider.Close()

	response := getUserConfig(t, NewUserConfigHandler(client, provider.URL).Handler(), "logos")
	if response.Code != http.StatusBadGateway {
		t.Fatalf("status = %d, want 502", response.Code)
	}
	if !strings.Contains(response.Body.String(), "User configuration token unavailable") {
		t.Fatalf("body = %s", response.Body.String())
	}
	if calls.Load() != 0 {
		t.Fatal("blade-oauth was called without a credential")
	}
}

// Without a configured endpoint there is nothing to proxy to; the request must
// not fall through to a default host.
func TestUserConfigWithoutAnEndpoint(t *testing.T) {
	client, err := auth.NewClient("http://127.0.0.1:1", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	client.UseIdentityResolver(&stubResolver{
		credential: auth.Credential{Token: "sk-blade-v3-abc", Source: auth.BearerSource},
	})
	response := getUserConfig(t, NewUserConfigHandler(client, "").Handler(), "logos")
	if response.Code != http.StatusBadGateway {
		t.Fatalf("status = %d, want 502", response.Code)
	}
}

// Only GET is declared. Through the gateway a PUT never reaches this handler —
// the route declares GET, so nginx sends other methods to Python's stub, which
// answers 405 exactly as the old implementation did. The handler still refuses
// them itself rather than serving a configuration for an unexpected method.
func TestUserConfigRejectsOtherMethods(t *testing.T) {
	handler, _, _ := userConfigFixture(t,
		&stubResolver{credential: auth.Credential{Token: "sk-blade-v3-abc", Source: auth.BearerSource}},
		respondJSON(`{"version":1,"values":{"logos": 1},"assets":{}}`))
	request := httptest.NewRequest(http.MethodPut, "/api/users/me/config/logos", nil)
	request.SetPathValue("key", "logos")
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusMethodNotAllowed {
		t.Fatalf("status = %d, want 405", response.Code)
	}
}

func TestEffectiveConfigKeepsAssetReferencesUserScoped(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("service") != "agent" {
			t.Error("missing service namespace")
		}
		id := "logo-a"
		if r.Header.Get("Authorization") == "Bearer token-b" {
			id = "logo-b"
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]any{"version": 1, "values": map[string]any{"logos": []string{"logos.0"}}, "assets": map[string]any{"logos.0": map[string]string{"id": id}}})
	}))
	defer upstream.Close()
	resolver := &stubResolver{credential: auth.Credential{Token: "token-a", Source: auth.BearerSource}}
	client, err := auth.NewClient("http://unused.invalid", upstream.Client(), 0)
	if err != nil {
		t.Fatal(err)
	}
	client.UseIdentityResolver(resolver)
	handler := NewUserConfigHandler(client, upstream.URL)
	assets := &fakePublicConfigAssets{body: []byte("png"), meta: bladeauth.AssetMeta{Size: 3, ContentType: "image/png"}}
	assetHandler := handler.AssetHandler(NewPublicConfigHandler(assets))
	for _, entry := range []struct{ token, id string }{{"token-a", "logo-a"}, {"token-b", "logo-b"}} {
		resolver.credential.Token = entry.token
		response := httptest.NewRecorder()
		handler.ManifestHandler().ServeHTTP(response, httptest.NewRequest(http.MethodGet, effectiveConfigPath, nil))
		if response.Code != 200 || !strings.Contains(response.Body.String(), "/api/config/effective/assets/logos.0?v="+entry.id) {
			t.Fatal(response.Body.String())
		}
		bad := publicConfigAssetRequest(assetHandler, "logos.0", "?v=another-user-logo")
		if bad.Code != 404 {
			t.Fatal(bad.Code)
		}
		good := publicConfigAssetRequest(assetHandler, "logos.0", "?v="+entry.id)
		if good.Code != 200 || assets.openedID != entry.id || good.Header().Get("Cache-Control") != "private, no-store" {
			t.Fatalf("asset %s: %d %s", entry.id, good.Code, good.Body.String())
		}
	}
}
