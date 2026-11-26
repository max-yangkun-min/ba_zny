package auth

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
	"github.com/golang-jwt/jwt/v5"
)

func verifierConfig() bladeauth.Config {
	cfg := bladeauth.DefaultConfig()
	cfg.OAuth.DeployMode = "box"
	cfg.Verify.Mode = "off"
	cfg.Verify.RevocationCheck = "off"
	return cfg
}

func newTestVerifier(t *testing.T, cfg bladeauth.Config) *CredentialVerifier {
	t.Helper()
	v, err := NewCredentialVerifier(cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(v.Close)
	return v
}

// P4/P5/P7: explicit identity wins once, including malformed empty Bearer.
func TestCredentialSources(t *testing.T) {
	for _, tc := range []struct {
		name, header, query, cookie string
		allow                       bool
		source                      CredentialSource
		token                       string
	}{
		{"bearer", " bEaReR A ", "Q", "C", true, BearerSource, "A"},
		{"bearer_tab", "Bearer\tA", "Q", "C", true, BearerSource, "A"},
		{"empty_bearer", "Bearer ", "Q", "C", true, BearerSource, ""},
		{"query", "Basic app", "Q", "C", true, QuerySource, "Q"},
		{"query_disabled", "", "Q", "C", false, CookieSource, "C"},
		{"cookie", "", "", "C", false, CookieSource, "C"},
		{"missing", "", "Q", "", false, "", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest("GET", "http://platform/api/sessions?token="+tc.query, nil)
			r.Header.Set("Authorization", tc.header)
			if tc.cookie != "" {
				r.AddCookie(&http.Cookie{Name: "configured", Value: tc.cookie})
			}
			r.AddCookie(&http.Cookie{Name: "blade_sdk_pat", Value: "never-an-api-identity"})
			got := SelectCredential(r, "configured", tc.allow)
			if got.Source != tc.source || got.Token != tc.token {
				t.Fatalf("wrong selected source: %s", got.Source)
			}
		})
	}
	t.Setenv("BLADE_APP_DOMAIN", "apps.example.test")
	r := httptest.NewRequest("GET", "http://platform.example.test/api/sessions", nil)
	r.Header.Set("Origin", "https://3000-s1-test.apps.example.test")
	r.AddCookie(&http.Cookie{Name: "blade_token", Value: "ambient"})
	if got := SelectCredential(r, "blade_token", false); got.Source != "" {
		t.Fatal("application borrowed platform cookie")
	}
	if r.Header.Get("Cookie") == "" {
		t.Fatal("selection mutated request")
	}
}

// E1/E3/E4 and P2/P3/P5: exercise real SDK errors, not fake error labels.
func TestCredentialRemoteErrorsAndCookie(t *testing.T) {
	token := bladeauth.PATPrefix + strings.Repeat("a", 32)
	for _, status := range []int{401, 429, 503, 500, 200} {
		t.Run(fmt.Sprint(status), func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/api/v1/pat/userinfo" || r.Header.Get("Authorization") != "Bearer "+token {
					t.Error("wrong SDK request")
				}
				w.Header().Set("Retry-After", "7")
				w.Header().Set("Set-Cookie", "injected=bad")
				w.WriteHeader(status)
				_, _ = w.Write([]byte(`{"malformed":true}`))
			}))
			defer server.Close()
			cfg := verifierConfig()
			cfg.OAuth.InternalEndpoint = server.URL
			cfg.Cookie.Domain = ".example.test"
			cfg.Cookie.Secure = true
			cfg.Cookie.SameSite = "none"
			v := newTestVerifier(t, cfg)
			for _, source := range []CredentialSource{BearerSource, QuerySource, CookieSource} {
				_, err := v.Verify(context.Background(), Credential{Token: token, Source: source})
				var authErr *UpstreamError
				if !errors.As(err, &authErr) {
					t.Fatalf("missing BA error: %v", err)
				}
				want := status
				if status == 500 || status == 200 {
					want = 502
				}
				if authErr.Status != want {
					t.Fatalf("status=%d want=%d", authErr.Status, want)
				}
				cleared := authErr.Header.Get("Set-Cookie")
				if (cleared != "") != (status == 401 && source == CookieSource) {
					t.Fatal("wrong cookie clearing decision")
				}
				if cleared != "" && (!strings.Contains(cleared, "Domain=example.test") || !strings.Contains(cleared, "Secure") || !strings.Contains(cleared, "SameSite=None")) {
					t.Fatal("lost configured cookie attributes")
				}
				if status == 429 || status == 503 {
					recorder := httptest.NewRecorder()
					CopyErrorHeaders(recorder, authErr.Header, true)
					if recorder.Header().Get("Retry-After") != "7" || recorder.Header().Get("Access-Control-Expose-Headers") != "Retry-After" {
						t.Fatal("lost retry headers")
					}
				}
			}
		})
	}
	cfg := verifierConfig()
	cfg.OAuth.InternalEndpoint = "http://127.0.0.1:1"
	v := newTestVerifier(t, cfg)
	for _, source := range []CredentialSource{BearerSource, QuerySource, CookieSource} {
		_, err := v.Verify(context.Background(), Credential{Token: "sk-blade-v2-existing-local-key", Source: source})
		var authErr *UpstreamError
		if !errors.As(err, &authErr) || authErr.Status != 401 {
			t.Fatal("legacy key did not fail locally")
		}
	}
}

func jwksPayload(key *rsa.PrivateKey, kid string) map[string]any {
	return map[string]any{"keys": []any{map[string]any{"kty": "RSA", "kid": kid, "alg": "RS256", "n": base64.RawURLEncoding.EncodeToString(key.N.Bytes()), "e": base64.RawURLEncoding.EncodeToString(big.NewInt(int64(key.E)).Bytes())}}}
}
func signedToken(t *testing.T, key *rsa.PrivateKey, kid string, claims jwt.MapClaims, method jwt.SigningMethod) string {
	t.Helper()
	token := jwt.NewWithClaims(method, claims)
	token.Header["kid"] = kid
	text, err := token.SignedString(key)
	if err != nil {
		t.Fatal(err)
	}
	return text
}

// P1 and D4: a signed token still needs an identity, expiry and supported alg;
// central revocation failures preserve availability, but cancellation never does.
func TestJWTIdentityAndRevocation(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	var mode atomic.Int32
	var jwksCalls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.Path, "well-known") {
			jwksCalls.Add(1)
			_ = json.NewEncoder(w).Encode(jwksPayload(key, "first"))
			return
		}
		if r.URL.Path != "/oauth/introspect" {
			t.Errorf("wrong path %s", r.URL.Path)
		}
		if mode.Load() == 1 {
			w.WriteHeader(503)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"active": mode.Load() != 2})
	}))
	defer server.Close()
	cfg := verifierConfig()
	cfg.OAuth.InternalEndpoint = server.URL
	cfg.OAuth.ClientID = "ba"
	cfg.OAuth.ClientSecret = "test"
	cfg.Verify.RevocationCheck = "online"
	cfg.Verify.RevocationCacheTTLSeconds = -1
	v := newTestVerifier(t, cfg)
	now := time.Now().Unix()
	for _, tc := range []struct {
		name   string
		claims jwt.MapClaims
		method jwt.SigningMethod
		valid  bool
	}{
		{"valid", jwt.MapClaims{"sub": "external", "exp": now + 600, "role": "admin"}, jwt.SigningMethodRS256, true},
		{"missing_exp", jwt.MapClaims{"sub": "external"}, jwt.SigningMethodRS256, false},
		{"missing_sub", jwt.MapClaims{"exp": now + 600}, jwt.SigningMethodRS256, false},
		{"numeric_sub", jwt.MapClaims{"sub": 12, "exp": now + 600}, jwt.SigningMethodRS256, false},
		{"future_iat", jwt.MapClaims{"sub": "external", "exp": now + 600, "iat": now + 300}, jwt.SigningMethodRS256, false},
		{"future_nbf", jwt.MapClaims{"sub": "external", "exp": now + 600, "nbf": now + 300}, jwt.SigningMethodRS256, false},
		{"expired", jwt.MapClaims{"sub": "external", "exp": now - 60}, jwt.SigningMethodRS256, false},
		{"clock_leeway", jwt.MapClaims{"sub": "external", "exp": now - 1}, jwt.SigningMethodRS256, true},
		{"rs512", jwt.MapClaims{"sub": "external", "exp": now + 600}, jwt.SigningMethodRS512, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			token := signedToken(t, key, "first", tc.claims, tc.method)
			got, err := v.Verify(context.Background(), Credential{Token: token, Source: BearerSource})
			if (err == nil) != tc.valid {
				t.Fatalf("valid=%v err=%v", tc.valid, err)
			}
			if tc.name == "valid" && (got.Claims.Sub != "external" || got.Claims.Role != "admin" || got.Kind != "jwt") {
				t.Fatal("claims lost")
			}
		})
	}
	token := signedToken(t, key, "first", jwt.MapClaims{"sub": "external", "exp": now + 600}, jwt.SigningMethodRS256)
	mode.Store(1)
	if _, err = v.Verify(context.Background(), Credential{Token: token, Source: CookieSource}); err != nil {
		t.Fatal("revocation outage denied signed token", err)
	}
	mode.Store(2)
	if _, err = v.Verify(context.Background(), Credential{Token: token, Source: CookieSource}); err == nil {
		t.Fatal("central revoke accepted")
	}
	if jwksCalls.Load() != 1 {
		t.Fatalf("JWKS cache missed: %d", jwksCalls.Load())
	}
}

// D3/E7: an overlapping caller may cancel without poisoning its follower;
// abandoned or shutdown work is canceled and cannot produce an identity.
func TestCredentialCancellationAndSharing(t *testing.T) {
	started := make(chan struct{}, 1)
	release := make(chan struct{})
	cancelled := make(chan struct{}, 1)
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		select {
		case started <- struct{}{}:
		default:
		}
		select {
		case <-release:
			_ = json.NewEncoder(w).Encode(map[string]any{"sub": "external", "typ": "pat", "exp": time.Now().Add(time.Minute).Unix()})
		case <-r.Context().Done():
			select {
			case cancelled <- struct{}{}:
			default:
			}
		}
	}))
	defer server.Close()
	cfg := verifierConfig()
	cfg.OAuth.InternalEndpoint = server.URL
	v := newTestVerifier(t, cfg)
	credential := Credential{Token: bladeauth.PATPrefix + strings.Repeat("b", 32), Source: BearerSource}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := v.Verify(ctx, credential); !errors.Is(err, context.Canceled) {
		t.Fatal("pre-cancel accepted")
	}
	if calls.Load() != 0 {
		t.Fatal("pre-cancel performed IO")
	}
	leader, cancelLeader := context.WithCancel(context.Background())
	result := make(chan error, 2)
	go func() { _, err := v.Verify(leader, credential); result <- err }()
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("request did not start")
	}
	var followers sync.WaitGroup
	followers.Add(16)
	successes := make(chan error, 16)
	for i := 0; i < 16; i++ {
		go func() { defer followers.Done(); _, err := v.Verify(context.Background(), credential); successes <- err }()
	}
	close(release)
	followers.Wait()
	cancelLeader()
	<-result
	for i := 0; i < 16; i++ {
		if err := <-successes; err != nil {
			t.Fatal(err)
		}
	}
	if calls.Load() != 1 {
		t.Fatalf("same token caused %d upstream calls", calls.Load())
	}
	v.Close()
	if _, err := v.Verify(context.Background(), credential); err == nil {
		t.Fatal("closed verifier returned cached identity")
	}
}

func TestCredentialAbandonedWorkAndBudget(t *testing.T) {
	started := make(chan struct{}, 1)
	stopped := make(chan struct{}, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		started <- struct{}{}
		<-r.Context().Done()
		stopped <- struct{}{}
	}))
	defer server.Close()
	cfg := verifierConfig()
	cfg.OAuth.InternalEndpoint = server.URL
	v := newTestVerifier(t, cfg)
	for i, deadline := range []bool{false, true} {
		credential := Credential{Token: bladeauth.PATPrefix + fmt.Sprintf("%032x", i), Source: CookieSource}
		ctx, cancel := context.WithCancel(context.Background())
		if deadline {
			cancel()
			ctx, cancel = context.WithTimeout(context.Background(), 50*time.Millisecond)
		}
		result := make(chan error, 1)
		go func() { _, err := v.Verify(ctx, credential); result <- err }()
		select {
		case <-started:
		case <-time.After(time.Second):
			t.Fatal("request not started")
		}
		if !deadline {
			cancel()
		}
		err := <-result
		cancel()
		if deadline {
			var authErr *UpstreamError
			if !errors.As(err, &authErr) || authErr.Status != 503 || !errors.Is(err, context.DeadlineExceeded) || authErr.Header.Get("Set-Cookie") != "" {
				t.Fatalf("budget mislabeled: %v", err)
			}
		} else if !errors.Is(err, context.Canceled) {
			t.Fatal("cancellation lost", err)
		}
		select {
		case <-stopped:
		case <-time.After(time.Second):
			t.Fatal("abandoned SDK work continued")
		}
	}
}

func TestPATWebSessionAndExpiry(t *testing.T) {
	var expired atomic.Bool
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		expiry := time.Now().Add(time.Minute).Unix()
		if expired.Load() {
			expiry = time.Now().Add(-time.Second).Unix()
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"sub": "external", "typ": "pat", "exp": expiry})
	}))
	defer server.Close()
	cfg := verifierConfig()
	cfg.OAuth.InternalEndpoint = server.URL
	v := newTestVerifier(t, cfg)
	for i, prefix := range []string{bladeauth.PATPrefix, bladeauth.PATPrefix + "web-"} {
		credential := Credential{Token: prefix + fmt.Sprintf("%032x", i), Source: CookieSource}
		got, err := v.Verify(context.Background(), credential)
		if err != nil {
			t.Fatal(err)
		}
		expected := "pat"
		if i == 1 {
			expected = "web_session"
		}
		if got.Kind != expected || got.Claims.ExpiresAt.IsZero() {
			t.Fatal("lost credential lifecycle")
		}
		if _, err = v.Verify(context.Background(), credential); err != nil {
			t.Fatal(err)
		}
	}
	if calls.Load() != 2 {
		t.Fatal("SDK successful cache not reused")
	}
	expired.Store(true)
	_, err := v.Verify(context.Background(), Credential{Token: bladeauth.PATPrefix + strings.Repeat("c", 32), Source: CookieSource})
	var authErr *UpstreamError
	if !errors.As(err, &authErr) || authErr.Status != 401 {
		t.Fatal("expired PAT accepted")
	}
}

// Tokens use only Python SDK 0.4.18's public test identity/key, fixed iat/exp.
// No production key or network service is needed for cross-process mock login.
func TestPythonMockJWT(t *testing.T) {
	raw, err := os.ReadFile("testdata/python_mock_jwt.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct{ Sub, Name, Token string }
	if err = json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	cfg := verifierConfig()
	cfg.OAuth.Mock = true
	for _, tc := range cases {
		cfg.OAuth.MockUsers = append(cfg.OAuth.MockUsers, bladeauth.Claims{Sub: tc.Sub, Name: tc.Name})
	}
	v := newTestVerifier(t, cfg)
	for _, tc := range cases {
		got, err := v.Verify(context.Background(), Credential{Token: tc.Token, Source: CookieSource})
		if err != nil || got.Claims.Sub != tc.Sub || got.Claims.Name != tc.Name {
			t.Fatalf("Python mock JWT mismatch: %v", err)
		}
	}
}

func TestDuplicateCookieUsesPythonIdentity(t *testing.T) {
	for _, tc := range []struct {
		name, header, token string
		source              CredentialSource
	}{
		{"parent_last", "configured=host-user; configured=parent-user", "parent-user", CookieSource},
		{"host_last", "configured=parent-user; configured=host-user", "host-user", CookieSource},
		{"last_empty", "configured=previous-user; configured=", "", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest("GET", "http://platform.example.test/api/sessions", nil)
			r.Header.Set("Cookie", tc.header)
			got := SelectCredential(r, "configured", false)
			if got.Token != tc.token || got.Source != tc.source {
				t.Fatalf("duplicate cookie changed selected identity: %s", got.Source)
			}
		})
	}
}

func TestDuplicateQueryUsesPythonIdentity(t *testing.T) {
	for _, tc := range []struct {
		query, token string
		source       CredentialSource
	}{
		{"token=A&token=B", "B", QuerySource},
		{"token=A&token=", "C", CookieSource},
	} {
		r := httptest.NewRequest("GET", "http://platform/api/sessions/x/files/test?"+tc.query, nil)
		r.AddCookie(&http.Cookie{Name: "configured", Value: "C"})
		got := SelectCredential(r, "configured", true)
		if got.Token != tc.token || got.Source != tc.source {
			t.Fatalf("duplicate query changed selected identity: %s", got.Source)
		}
	}
}

func TestMalformedQueryCannotSwitchToCookie(t *testing.T) {
	for _, tc := range []struct {
		query, token string
		source       CredentialSource
	}{
		{"token=%ZZ", "", QuerySource},
		{"token=A&token=%ZZ", "", QuerySource},
		{"t%6fken=%ZZ", "", QuerySource},
		{"token=%ZZ&token=A", "A", QuerySource},
		{"token=%ZZ&token=", "C", CookieSource},
		{"token=A;extra=B", "A;extra=B", QuerySource},
	} {
		r := httptest.NewRequest("GET", "http://platform/api/sessions/x/files/test?"+tc.query, nil)
		r.AddCookie(&http.Cookie{Name: "configured", Value: "C"})
		got := SelectCredential(r, "configured", true)
		if got.Token != tc.token || got.Source != tc.source {
			t.Fatalf("malformed query changed selected source: %s", got.Source)
		}
		if got := SelectCredential(r, "configured", false); got.Source != CookieSource || got.Token != "C" {
			t.Fatal("disabled query participated in selection")
		}
	}
}

func TestCookieParseFailureCannotRestorePreviousIdentity(t *testing.T) {
	r := httptest.NewRequest("GET", "http://platform/api/sessions", nil)
	r.Header.Add("Cookie", "configured=previous-user")
	r.Header.Add("Cookie", `configured="invalid\value"`)
	got := SelectCredential(r, "configured", false)
	if got.Source != CookieSource || got.Token != "" {
		t.Fatal("invalid selected cookie restored another identity")
	}
	r.Header.Set("Cookie", "configured=first-header-user")
	r.Header.Add("Cookie", "configured=another-header-user")
	got = SelectCredential(r, "configured", false)
	if got.Token != "another-header-user" {
		t.Fatal("multiple Cookie headers changed Python header selection")
	}
	r.Header.Add("Cookie", "configured=")
	if got := SelectCredential(r, "configured", false); got.Source != "" {
		t.Fatal("empty last Cookie header did not overwrite earlier value")
	}
}

func TestPassiveBrowserRejectionNeverDeletesSharedCookie(t *testing.T) {
	r := httptest.NewRequest(http.MethodGet, "/api/sessions", nil)
	r.AddCookie(&http.Cookie{Name: "configured", Value: "old-login"})
	r.Header.Set("X-Blade-Browser-Session", "passive")
	credential := SelectCredential(r, "configured", false)
	var failure *UpstreamError
	err := (&CredentialVerifier{}).failure(bladeauth.ErrInvalidToken, credential)
	if !errors.As(err, &failure) || failure.Status != 401 || failure.Header.Get("Set-Cookie") != "" {
		t.Fatalf("passive rejection: %v", err)
	}
}
