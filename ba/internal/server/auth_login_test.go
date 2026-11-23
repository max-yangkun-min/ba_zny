package server

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/users"
	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
	"github.com/golang-jwt/jwt/v5"
	"github.com/redis/go-redis/v9"
)

func oauthTestRedis(t *testing.T, opts *redis.Options) *redis.Client {
	t.Helper()
	opts.ContextTimeoutEnabled, opts.MaxRetries = true, -1
	client := redis.NewClient(opts)
	t.Cleanup(func() { _ = client.Close() })
	return client
}

func oauthTestRequest(handler http.HandlerFunc, method, target, host, proto string, form url.Values) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, target, strings.NewReader(form.Encode()))
	r.Host = host
	r.Header.Set("X-Forwarded-Proto", proto)
	if form != nil {
		r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	}
	w := httptest.NewRecorder()
	handler(w, r)
	return w
}

func loginStateFromRedirect(t *testing.T, response *httptest.ResponseRecorder) string {
	t.Helper()
	destination, err := url.Parse(response.Header().Get("Location"))
	if err != nil || response.Code != http.StatusFound || destination.Query().Get("state") == "" {
		t.Fatalf("expected authorize redirect with state, got %d %v", response.Code, err)
	}
	return destination.Query().Get("state")
}

func TestAuthLoginAuthorize(t *testing.T) {
	t.Setenv("BLADE_APP_DOMAIN", "apps.test")
	cfg := bladeauth.DefaultConfig()
	cfg.OAuth.ClientID = "browser-client"
	cfg.OAuth.PublicEndpoint = "https://login.example.test///"
	redisServer := miniredis.RunT(t)
	login := &oauthLogin{
		config: auth.LoginConfig{Config: cfg, CallbackBaseURL: "https://fallback.test/callback/"},
		redis:  oauthTestRedis(t, &redis.Options{Addr: redisServer.Addr()}),
	}
	for _, tc := range []struct {
		name, mode, provider, host, proto, query, location, callback, next, channel string
	}{
		{"server app domain", "server", "blade-oauth", "abcd1234.apps.test:8020", "https", "channel=older&channel=+gold+&channel_id=ignored",
			"https://login.example.test/oauth/authorize", "https://abcd1234.apps.test:8020" + authCallbackPath, "https://abcd1234.apps.test:8020/", "gold"},
		{"box IPv6", "box", "casdoor", "[2001:db8::1]:8020", "https, http", "channel=++&channel_id=affiliate&next=https%3A%2F%2F%5B2001%3Adb8%3A%3A1%5D%3A9000%2Fapp",
			"https://[2001:db8::1]:19000/login/oauth/authorize", "https://[2001:db8::1]:8020" + authCallbackPath, "https://[2001:db8::1]:9000/app", "affiliate"},
		{"no host", "box", "blade-oauth", "", "", "channel_token=campaign",
			"http://127.0.0.1:19000/oauth/authorize", "https://fallback.test/callback", "http://127.0.0.1/", "campaign"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			login.config.OAuth.DeployMode, login.config.OAuth.Provider = tc.mode, tc.provider
			w := oauthTestRequest(login.login, http.MethodGet, authLoginPath+"?"+tc.query, tc.host, tc.proto, nil)
			state := loginStateFromRedirect(t, w)
			destination, _ := url.Parse(w.Header().Get("Location"))
			query := destination.Query()
			if destination.Scheme+"://"+destination.Host+destination.Path != tc.location ||
				query.Get("redirect_uri") != tc.callback || query.Get("client_id") != "browser-client" ||
				query.Get("response_type") != "code" || query.Get("scope") != "openid profile email" || query.Get("channel") != tc.channel {
				t.Fatalf("unexpected authorize URL %s", destination)
			}
			random, err := base64.RawURLEncoding.DecodeString(state)
			if err != nil || len(random) != 32 {
				t.Fatal("unexpected state format")
			}
			key := oauthStateKey + state
			if next, err := redisServer.Get(key); err != nil || next != tc.next || redisServer.TTL(key) != 300*time.Second {
				t.Fatalf("state next=%q TTL=%v err=%v", next, redisServer.TTL(key), err)
			}
		})
	}
	for _, tc := range []struct{ next, detail string }{
		{"", "next must be an absolute URL"}, {"/relative", "next must be an absolute URL"},
		{"javascript://app.test/%0aalert(1)", "next must be an absolute URL"},
		{"https://other.test/", "next origin is not allowed"},
	} {
		w := oauthTestRequest(login.login, http.MethodGet, authLoginPath+"?next="+url.QueryEscape(tc.next), "app.test", "", nil)
		if w.Code != 400 || !strings.Contains(w.Body.String(), tc.detail) {
			t.Fatalf("next %q: %d %s", tc.next, w.Code, w.Body.String())
		}
	}
	if w := oauthTestRequest(login.login, http.MethodPost, authLoginPath, "app.test", "", nil); w.Code != 404 {
		t.Fatalf("non-mock POST: %d", w.Code)
	}
}

func TestOAuthCallback(t *testing.T) {
	fakeRedis := miniredis.RunT(t)
	opts := &redis.Options{Addr: fakeRedis.Addr()}
	if address := os.Getenv("BA_OAUTH_TEST_REDIS_URL"); address != "" {
		var err error
		opts, err = redis.ParseURL(address)
		if err != nil {
			t.Fatal(err)
		}
	}
	first, second := oauthTestRedis(t, opts), oauthTestRedis(t, opts)
	store := authChainStore(t)
	if dsn := os.Getenv("BA_OAUTH_TEST_POSTGRES_URL"); dsn != "" {
		store = oauthPostgresStore(t, dsn)
	}

	cfg := bladeauth.DefaultConfig()
	cfg.OAuth.Provider = "blade-oauth"
	cfg.OAuth.ClientID = "oauth-test"
	cfg.Verify.Mode = "off"
	cfg.Verify.RevocationCheck = "off"
	cfg.Cookie = bladeauth.CookieConfig{Name: "access", RefreshName: "refresh", Domain: "example.test",
		SameSite: "none", Secure: true, RefreshMaxAge: 4321}
	signingKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	token := jwt.NewWithClaims(jwt.SigningMethodRS256, jwt.MapClaims{
		"sub": "login-user", "name": "Login User", "preferred_username": "oauth-alias",
		"exp": time.Now().Add(time.Hour).Unix(),
	})
	token.Header["kid"] = "oauth-test"
	signed, err := token.SignedString(signingKey)
	if err != nil {
		t.Fatal(err)
	}
	var exchanges atomic.Int32
	var jwksAvailable atomic.Bool
	jwksAvailable.Store(true)
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case cfg.OAuth.JWKSPath():
			if !jwksAvailable.Load() {
				http.Error(w, "unavailable", 503)
				return
			}
			enc := base64.RawURLEncoding.EncodeToString
			_ = json.NewEncoder(w).Encode(map[string]any{"keys": []map[string]string{{
				"kid": "oauth-test", "kty": "RSA", "alg": "RS256", "use": "sig",
				"n": enc(signingKey.N.Bytes()), "e": enc(big.NewInt(int64(signingKey.E)).Bytes()),
			}}})
		case "/oauth/token":
			exchanges.Add(1)
			if r.Method != http.MethodPost || r.FormValue("redirect_uri") != "https://app.example.test:8020"+authCallbackPath ||
				r.FormValue("client_id") != cfg.OAuth.ClientID || r.FormValue("grant_type") != "authorization_code" {
				t.Error("OIDC token request did not preserve the callback URL or OAuth form")
				http.Error(w, "invalid request", 400)
				return
			}
			switch r.FormValue("code") {
			case "valid":
				_ = json.NewEncoder(w).Encode(bladeauth.TokenSet{AccessToken: signed, RefreshToken: "refresh-token", ExpiresIn: 7200})
			case "invalid":
				_ = json.NewEncoder(w).Encode(bladeauth.TokenSet{AccessToken: "invalid"})
			default:
				http.Error(w, "exchange failed", 400)
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer provider.Close()
	cfg.OAuth.InternalEndpoint = provider.URL
	cfg.OAuth.PublicEndpoint = provider.URL
	cfg.OAuth.DeployMode = "server"
	verifier, err := auth.NewCredentialVerifier(cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(verifier.Close)
	login := oauthLogin{config: auth.LoginConfig{Config: cfg}, chain: newLocalAuthChain(verifier, store, nil, ""),
		redis: first, oidc: bladeauth.NewOIDCClient(cfg.OAuth)}
	replica := login
	replica.redis = second
	const host = "app.example.test:8020"
	newState := func() string {
		return loginStateFromRedirect(t, oauthTestRequest(login.login, http.MethodGet, authLoginPath, host, "https", nil))
	}
	callback := func(h oauthLogin, query string) *httptest.ResponseRecorder {
		return oauthTestRequest(h.callback, http.MethodGet, authCallbackPath+"?"+query, host, "https", nil)
	}
	state := newState()
	ttl, err := first.TTL(context.Background(), oauthStateKey+state).Result()
	if err != nil || ttl < 295*time.Second || ttl > 300*time.Second {
		t.Fatalf("state TTL=%v err=%v", ttl, err)
	}

	const clients = 24
	responses := make(chan *httptest.ResponseRecorder, clients)
	var ready sync.WaitGroup
	ready.Add(clients)
	start := make(chan struct{})
	for i := range clients {
		go func() {
			ready.Done()
			<-start
			h := login
			if i%2 == 0 {
				h = replica
			}
			responses <- callback(h, "code=valid&state="+state)
		}()
	}
	ready.Wait()
	close(start)
	var winners int
	for range clients {
		w := <-responses
		if w.Code == http.StatusFound {
			winners++
			if w.Header().Get("Location") != "https://"+host+"/" {
				t.Fatal("callback lost the original next URL")
			}
			cookies := w.Result().Cookies()
			if len(cookies) != 2 || cookies[0].Name != "access" || cookies[0].Value != signed || cookies[0].MaxAge != 7200 ||
				cookies[1].Name != "refresh" || cookies[1].Value != "refresh-token" || cookies[1].MaxAge != 4321 {
				t.Fatal("OAuth cookies lost token values or TTLs")
			}
			for _, cookie := range cookies {
				if !cookie.HttpOnly || !cookie.Secure || cookie.Domain != "example.test" ||
					cookie.SameSite != http.SameSiteNoneMode || cookie.Path != "/" {
					t.Fatal("OAuth cookie policy was not preserved")
				}
			}
		} else if w.Code != 400 || !strings.Contains(w.Header().Get("Content-Type"), "text/html") ||
			!strings.Contains(w.Body.String(), "登录状态已失效") || !strings.Contains(w.Body.String(), `href="/"`) {
			t.Fatalf("unexpected concurrent callback: %d %s %s", w.Code, w.Header().Get("Content-Type"), w.Body.String())
		}
	}
	if winners != 1 || exchanges.Load() != 1 {
		t.Fatalf("single-use state: winners=%d exchanges=%d", winners, exchanges.Load())
	}
	var count int
	if err := store.DB.QueryRow("SELECT COUNT(*) FROM users WHERE username='oauth-alias'").Scan(&count); err != nil || count != 1 {
		t.Fatalf("user provisioning: count=%d err=%v", count, err)
	}
	state = newState()
	if opts.Addr == fakeRedis.Addr() {
		fakeRedis.FastForward(301 * time.Second)
	} else {
		// Shorten this key only, then wait for Redis to expire it.
		if err := first.PExpire(context.Background(), oauthStateKey+state, time.Millisecond).Err(); err != nil {
			t.Fatal(err)
		}
		for deadline := time.Now().Add(time.Second); ; {
			n, err := first.Exists(context.Background(), oauthStateKey+state).Result()
			if err != nil || time.Now().After(deadline) {
				t.Fatalf("state did not expire: %v", err)
			}
			if n == 0 {
				break
			}
			time.Sleep(time.Millisecond)
		}
	}
	for _, tc := range []struct {
		query  string
		status int
	}{
		{"code=valid&state=" + state, 400}, {"code=valid&state=forged", 400},
		{"code=valid", 422}, {"state=missing-code", 422}, {"code=valid&state=", 400},
		{"code=invalid&state=" + newState(), 401}, {"code=upstream-error&state=" + newState(), 500},
	} {
		if w := callback(replica, tc.query); w.Code != tc.status || len(w.Result().Cookies()) != 0 {
			t.Fatalf("callback got %d, want %d: %s", w.Code, tc.status, w.Body.String())
		}
	}
	apiReq := httptest.NewRequest(http.MethodGet, authCallbackPath+"?code=valid&state=forged", nil)
	apiReq.Host = host
	apiReq.Header.Set("Accept", "application/json")
	apiRec := httptest.NewRecorder()
	replica.callback(apiRec, apiReq)
	if apiRec.Code != 400 || !strings.Contains(apiRec.Header().Get("Content-Type"), "application/json") ||
		!strings.Contains(apiRec.Body.String(), "登录状态已失效，请重新登录") {
		t.Fatalf("API callback invalid state: %d %s %s", apiRec.Code, apiRec.Header().Get("Content-Type"), apiRec.Body.String())
	}
	jwksAvailable.Store(false)
	coldVerifier, err := auth.NewCredentialVerifier(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer coldVerifier.Close()
	replica.chain = newLocalAuthChain(coldVerifier, store, nil, "")
	if w := callback(replica, "code=valid&state="+newState()); w.Code != 503 {
		t.Fatalf("JWKS outage=%d", w.Code)
	}
}

func oauthPostgresStore(t *testing.T, dsn string) *users.Store {
	t.Helper()
	database, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = database.Close() })
	// The caller supplies a disposable database.
	for _, statement := range []string{
		`CREATE TEMP TABLE users(id TEXT PRIMARY KEY,username TEXT NOT NULL UNIQUE,password_hash TEXT NOT NULL DEFAULT '',avatar_url TEXT,display_name TEXT,org_id TEXT,created_at TEXT NOT NULL)`,
		`CREATE TEMP TABLE oauth_accounts(id BIGSERIAL PRIMARY KEY,user_id TEXT NOT NULL,provider TEXT NOT NULL,provider_user_id TEXT NOT NULL,union_id TEXT,provider_username TEXT,avatar_url TEXT,created_at TEXT NOT NULL,UNIQUE(provider,provider_user_id))`,
	} {
		if _, err := database.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	database.SetMaxOpenConns(1)
	return &users.Store{DB: database, PostgreSQL: true}
}

func TestOAuthStateStoreFailure(t *testing.T) {
	backend := miniredis.RunT(t)
	login := oauthLogin{redis: oauthTestRedis(t, &redis.Options{Addr: backend.Addr()})}
	state := "code=valid&state=lost"
	backend.Close()
	for _, test := range []struct {
		handler http.HandlerFunc
		target  string
	}{
		{login.login, authLoginPath}, {login.callback, authCallbackPath + "?" + state},
	} {
		if w := oauthTestRequest(test.handler, http.MethodGet, test.target, "app.test", "", nil); w.Code != 503 {
			t.Fatalf("Redis unavailable=%d", w.Code)
		}
	}

	stuck := oauthTestRedis(t, &redis.Options{
		Dialer: func(ctx context.Context, _, _ string) (net.Conn, error) {
			<-ctx.Done()
			return nil, ctx.Err()
		},
	})
	login.redis = stuck
	r := httptest.NewRequest(http.MethodGet, authCallbackPath+"?"+state, nil)
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Millisecond)
	defer cancel()
	w := httptest.NewRecorder()
	login.callback(w, r.WithContext(ctx))
	if w.Code != 504 {
		t.Fatalf("Redis timeout=%d %s", w.Code, w.Body.String())
	}
}

func TestAuthLoginMock(t *testing.T) {
	path := filepath.Join(t.TempDir(), "oauth.yaml")
	config := `oauth:
  client_id: mock-browser
  client_secret: test
  mock: true
  mock_login_page: true
  mock_users:
    - {sub: first, preferred_username: alice, email: alice@example.test, name: Alice, password: secret}
    - {sub: second, preferred_username: bob, email: bob@example.test, name: Bob, password: ' two ', given_name: Bobby, roles: [editor], groups: [staff], properties: {team: product}}
`
	if err := os.WriteFile(path, []byte(config), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("OAUTH_CONFIG_YAML_PATH", path)
	t.Setenv("BLADE_ENV", "development")
	cfg, err := auth.LoadLoginConfig("unused")
	if err != nil {
		t.Fatal(err)
	}
	verifier, err := auth.NewCredentialVerifier(cfg.Config)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(verifier.Close)
	login := oauthLogin{config: cfg, chain: newLocalAuthChain(verifier, authChainStore(t), nil, "")}
	const host = "app.test"
	login.config.MockLoginPage = false
	w := oauthTestRequest(login.login, http.MethodGet, authLoginPath, host, "", nil)
	access, refresh := checkMockCookies(t, verifier, w, "first")

	redisServer := miniredis.RunT(t)
	login.config.MockLoginPage = true
	login.redis = oauthTestRedis(t, &redis.Options{Addr: redisServer.Addr()})
	w = oauthTestRequest(login.login, http.MethodGet, authLoginPath+"?error="+url.QueryEscape("<script>alert(1)</script>"), host, "", nil)
	if w.Code != 200 || w.Header().Get("Content-Type") != "text/html; charset=utf-8" || strings.Contains(w.Body.String(), "<script>") ||
		!strings.Contains(w.Body.String(), "&lt;script&gt;") {
		t.Fatalf("unexpected login form status/content: %d", w.Code)
	}
	statePattern := regexp.MustCompile(`name="state" value="([A-Za-z0-9_-]+)"`)
	state := func(w *httptest.ResponseRecorder) string {
		t.Helper()
		match := statePattern.FindStringSubmatch(w.Body.String())
		if len(match) != 2 {
			t.Fatal("form lacks state")
		}
		return match[1]
	}
	form := url.Values{"state": {state(w)}, "username": {" bob@example.test "}, "password": {"wrong"}}
	submit := func() *httptest.ResponseRecorder {
		return oauthTestRequest(login.login, http.MethodPost, authLoginPath, host, "", form)
	}
	w = submit()
	if w.Code != 401 || !strings.Contains(w.Body.String(), "用户名或密码错误") || state(w) == form.Get("state") {
		t.Fatal("wrong password did not get a retry state")
	}
	if replay := submit(); replay.Code != 400 || !strings.Contains(replay.Header().Get("Content-Type"), "application/json") ||
		!strings.Contains(replay.Body.String(), "登录状态已失效，请重新登录") {
		t.Fatalf("replayed form state=%d %s %s", replay.Code, replay.Header().Get("Content-Type"), replay.Body.String())
	}
	htmlReq := httptest.NewRequest(http.MethodPost, authLoginPath, strings.NewReader(form.Encode()))
	htmlReq.Host = host
	htmlReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	htmlReq.Header.Set("Accept", "text/html,application/xhtml+xml")
	htmlRec := httptest.NewRecorder()
	login.login(htmlRec, htmlReq)
	if htmlRec.Code != 400 || !strings.Contains(htmlRec.Header().Get("Content-Type"), "text/html") ||
		!strings.Contains(htmlRec.Body.String(), "登录状态已失效") {
		t.Fatalf("browser replayed form state=%d %s %s", htmlRec.Code, htmlRec.Header().Get("Content-Type"), htmlRec.Body.String())
	}
	form.Set("state", state(w))
	form.Set("password", " two ")
	w = submit()
	secondAccess, secondRefresh := checkMockCookies(t, verifier, w, "second")
	form.Del("password")
	if w := submit(); w.Code != 422 {
		t.Fatalf("missing password=%d", w.Code)
	}
	w = oauthTestRequest(login.login, http.MethodGet, authLoginPath, host, "", nil)
	w = oauthTestRequest(login.callback, http.MethodGet, authCallbackPath+"?code=mock-code&state="+state(w), host, "", nil)
	checkMockCookies(t, verifier, w, "first")

	if output := os.Getenv("BA_OAUTH_TEST_MOCK_OUTPUT"); output != "" {
		data, err := json.Marshal(map[string]any{
			"config": config, "tokens": [][]string{{access, refresh, "first"}, {secondAccess, secondRefresh, "second"}},
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(output, data, 0600); err != nil {
			t.Fatal(err)
		}
	}
}

func checkMockCookies(t *testing.T, verifier *auth.CredentialVerifier, w *httptest.ResponseRecorder, sub string) (string, string) {
	t.Helper()
	cookies := w.Result().Cookies()
	if w.Code != 302 || w.Header().Get("Location") != "http://app.test/" || len(cookies) != 2 {
		t.Fatalf("expected successful mock login, got %d with %d cookies", w.Code, len(cookies))
	}
	if cookies[0].MaxAge != 604800 || cookies[0].SameSite != http.SameSiteLaxMode ||
		cookies[1].Value != "blade-auth-client-mock-refresh-token:"+sub || cookies[1].MaxAge != 2592000 {
		t.Fatal("mock token cookie policy changed")
	}
	verified, err := verifier.Verify(context.Background(), auth.Credential{Token: cookies[0].Value, Source: auth.BearerSource})
	if err != nil || verified.Claims.Sub != sub {
		t.Fatalf("Go verifier failed for mock user %s: %v", sub, err)
	}
	return cookies[0].Value, cookies[1].Value
}

func TestOAuthOpenAPIOwnership(t *testing.T) {
	paths := documentPaths(t, renderAPIDocument(t, false))
	for path, methods := range map[string][]string{
		authLoginPath: {"get", "post"}, authCallbackPath: {"get"},
		"/api/auth/me": {"get"}, "/api/auth/logout": {"get", "post"}, "/api/auth/refresh": {"post"}, "/api/auth/providers": {"get"},
	} {
		want := "python"
		if path == authLoginPath || path == authCallbackPath {
			want = "go"
		}
		for _, method := range methods {
			operation, _ := paths[path][method].(map[string]any)
			if operation["x-served-by"] != want {
				t.Errorf("%s %s must be served by %s", method, path, want)
			}
		}
	}
}
