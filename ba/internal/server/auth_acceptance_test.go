package server

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
	"github.com/golang-jwt/jwt/v5"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/users"
	"github.com/blade-hq/blade-agent/ba/internal/license"
)

// This file holds the A6 (#2467) acceptance cases that finish in seconds. The
// timed ones — the 60 second hot-request run, the ten second revocation
// deadline and the PostgreSQL matrix — live in auth_capacity_test.go behind the
// "acceptance" build tag so the default `go test ./...` stays fast.
//
// What makes these acceptance rather than unit tests: the SDK verifier, the
// landing transaction, the admission wrapper and the route table are all the
// real ones, and blade-oauth is replaced by an HTTP server rather than by a
// stub inside the process. Everything the chain claims about latency, upstream
// status codes and cache lifetime is therefore measured across a socket.

// fakeOAuth serves the three blade-oauth endpoints the SDK actually calls:
// JWKS for RS256 web tokens, PAT userinfo for opaque v3 tokens, and token
// introspection for online revocation.
type fakeOAuth struct {
	server                    *httptest.Server
	mu                        sync.Mutex
	patSubjects               map[string]string
	revoked                   map[string]bool
	latency                   atomic.Int64 // added to every answer, in nanoseconds
	forcedStatus              atomic.Int64 // when set, the status every answer uses
	patCalls, introspectCalls atomic.Int64
}

// One key for the whole package: generating RSA keys per test would cost more
// than the tests themselves.
var (
	acceptanceKeyOnce sync.Once
	acceptanceKey     *rsa.PrivateKey
)

func oauthSigningKey(t *testing.T) *rsa.PrivateKey {
	t.Helper()
	acceptanceKeyOnce.Do(func() {
		key, err := rsa.GenerateKey(rand.Reader, 2048)
		if err != nil {
			t.Fatal(err)
		}
		acceptanceKey = key
	})
	return acceptanceKey
}

func newFakeOAuth(t *testing.T) *fakeOAuth {
	t.Helper()
	oauth := &fakeOAuth{patSubjects: map[string]string{}, revoked: map[string]bool{}}
	key := oauthSigningKey(t)
	mux := http.NewServeMux()
	mux.HandleFunc("/.well-known/jwks.json", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"keys": []map[string]string{{
			"kty": "RSA", "alg": "RS256", "use": "sig", "kid": "acceptance",
			"n": base64.RawURLEncoding.EncodeToString(key.PublicKey.N.Bytes()),
			"e": base64.RawURLEncoding.EncodeToString(big.NewInt(int64(key.PublicKey.E)).Bytes()),
		}}})
	})
	mux.HandleFunc("/api/v1/pat/userinfo", oauth.servePATUserinfo)
	mux.HandleFunc("/oauth/introspect", oauth.serveIntrospect)
	oauth.server = httptest.NewServer(mux)
	t.Cleanup(oauth.server.Close)
	return oauth
}

// answer applies the injected latency and any forced upstream status, and
// reports whether the caller still has to produce a body.
func (o *fakeOAuth) answer(w http.ResponseWriter) bool {
	if delay := time.Duration(o.latency.Load()); delay > 0 {
		time.Sleep(delay)
	}
	if status := int(o.forcedStatus.Load()); status != 0 {
		w.Header().Set("Retry-After", "3")
		w.WriteHeader(status)
		return false
	}
	return true
}

func (o *fakeOAuth) servePATUserinfo(w http.ResponseWriter, r *http.Request) {
	o.patCalls.Add(1)
	if !o.answer(w) {
		return
	}
	token := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	o.mu.Lock()
	subject, known := o.patSubjects[token]
	revoked := o.revoked[token]
	o.mu.Unlock()
	if !known || revoked {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"sub": subject, "typ": bladeauth.PATTokenType,
		"preferred_username": subject, "name": subject + " display",
		"exp": time.Now().Add(time.Hour).Unix(),
	})
}

func (o *fakeOAuth) serveIntrospect(w http.ResponseWriter, r *http.Request) {
	o.introspectCalls.Add(1)
	if !o.answer(w) {
		return
	}
	_ = r.ParseForm()
	o.mu.Lock()
	revoked := o.revoked[r.PostForm.Get("token")]
	o.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"active": !revoked})
}

// issuePAT mints an opaque v3 PAT the way blade-oauth does: the body carries no
// claims, so only this server knows which subject it belongs to.
func (o *fakeOAuth) issuePAT(t *testing.T, subject string) string {
	t.Helper()
	body := make([]byte, 16)
	if _, err := rand.Read(body); err != nil {
		t.Fatal(err)
	}
	token := bladeauth.PATPrefix + hex.EncodeToString(body)
	o.mu.Lock()
	o.patSubjects[token] = subject
	o.mu.Unlock()
	return token
}

func (o *fakeOAuth) issueJWT(t *testing.T, subject string) string {
	t.Helper()
	token := jwt.NewWithClaims(jwt.SigningMethodRS256, jwt.MapClaims{
		"sub": subject, "preferred_username": subject, "name": subject + " display",
		"iat": time.Now().Add(-time.Minute).Unix(), "exp": time.Now().Add(time.Hour).Unix(),
	})
	token.Header["kid"] = "acceptance"
	signed, err := token.SignedString(oauthSigningKey(t))
	if err != nil {
		t.Fatal(err)
	}
	return signed
}

// issueExpiredJWT mints a token that was valid until the given duration ago.
func (o *fakeOAuth) issueExpiredJWT(t *testing.T, subject string, expiredFor time.Duration) string {
	t.Helper()
	token := jwt.NewWithClaims(jwt.SigningMethodRS256, jwt.MapClaims{
		"sub": subject, "preferred_username": subject, "name": subject + " display",
		"iat": time.Now().Add(-expiredFor - time.Hour).Unix(),
		"exp": time.Now().Add(-expiredFor).Unix(),
	})
	token.Header["kid"] = "acceptance"
	signed, err := token.SignedString(oauthSigningKey(t))
	if err != nil {
		t.Fatal(err)
	}
	return signed
}

func (o *fakeOAuth) revoke(token string) {
	o.mu.Lock()
	o.revoked[token] = true
	o.mu.Unlock()
}

// acceptanceGateway is the gateway a migrated request actually traverses: the
// route table with its admission wrapper, the session handler's own ACL, and an
// auth.Client whose identity comes from the local chain instead of Python.
type acceptanceGateway struct {
	http.Handler
	chain     *localAuthChain
	store     *users.Store
	oauth     *fakeOAuth
	whoami    *atomic.Int64
	pythonURL string
}

func acceptanceConfig(oauth *fakeOAuth) bladeauth.Config {
	return bladeauth.Config{
		OAuth: bladeauth.OAuthConfig{
			ClientID: "blade-agent", ClientSecret: "acceptance-secret",
			InternalEndpoint: oauth.server.URL, Provider: "blade-oauth", DeployMode: "box",
		},
		Cookie: bladeauth.CookieConfig{Name: "blade_session", SameSite: "lax"},
		Verify: bladeauth.VerifyConfig{Mode: "off", RevocationCheck: "online"},
	}
}

// newAcceptanceGateway wires the real chain into the real router. python is the
// upstream the bridge would have called; every test here asserts it is never
// reached, and one of them keeps it deliberately blocked.
func newAcceptanceGateway(
	t *testing.T, oauth *fakeOAuth, licenses licenseChecker, python http.Handler, sessions *sql.DB,
) *acceptanceGateway {
	t.Helper()
	verifier, err := auth.NewCredentialVerifier(acceptanceConfig(oauth))
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	verifier.Start(ctx)
	t.Cleanup(func() { cancel(); verifier.Close() })

	var whoami atomic.Int64
	if python == nil {
		python = http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"user_id":"answered-by-python"}`))
		})
	}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		whoami.Add(1)
		python.ServeHTTP(w, r)
	}))
	t.Cleanup(upstream.Close)
	// A short client timeout keeps a blocked Python from holding the test open;
	// the point of the switch is that nothing waits on it at all.
	client, err := auth.NewClient(upstream.URL, &http.Client{Timeout: 500 * time.Millisecond}, 0)
	if err != nil {
		t.Fatal(err)
	}

	store := authChainStore(t)
	chain := newLocalAuthChain(verifier, store, licenses, "blade_session")
	client.UseIdentityResolver(chain)

	if sessions == nil {
		sessions = sessionHandlerDB(t)
	}
	handler := NewSessionHandler(sessions, client)
	table := []route{
		{name: "sessions", path: "/api/sessions", methods: []string{http.MethodGet}, handler: handler},
		{name: "session_detail", path: "/api/sessions/{session_id}", methods: []string{http.MethodGet}, handler: handler},
	}
	return &acceptanceGateway{
		Handler: routerWithRoutesPolicy(table, nil, false),
		chain:   chain, store: store, oauth: oauth, whoami: &whoami, pythonURL: upstream.URL,
	}
}

func acceptanceRequest(token string) *http.Request {
	request := httptest.NewRequest(http.MethodGet, "/api/sessions", nil)
	request.Header.Set("Authorization", "Bearer "+token)
	return request
}

func (g *acceptanceGateway) do(request *http.Request) *httptest.ResponseRecorder {
	response := httptest.NewRecorder()
	g.ServeHTTP(response, request)
	return response
}

func (g *acceptanceGateway) userCount(t *testing.T) int {
	t.Helper()
	var rows int
	if err := g.store.DB.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&rows); err != nil {
		t.Fatal(err)
	}
	return rows
}

// §8.1 "故障隔离": a blocked Python event loop must not appear in a migrated
// request at all. The upstream here never answers — strictly worse than the
// contract's 30 second block — and is held that way for the whole test.
func TestAcceptanceIdentityNeverWaitsForPython(t *testing.T) {
	blocked := make(chan struct{})
	t.Cleanup(func() { close(blocked) })
	oauth := newFakeOAuth(t)
	gateway := newAcceptanceGateway(t, oauth, &fakeLicense{}, http.HandlerFunc(
		func(_ http.ResponseWriter, r *http.Request) {
			select {
			case <-blocked:
			case <-r.Context().Done():
			}
		}), nil)

	// The negative control: a bridge client against an equally blocked Python
	// cannot answer, so a clean pass below is the switch working rather than a
	// lucky upstream. It gets its own server to keep the gateway's whoami count
	// at a plain zero.
	control := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		select {
		case <-blocked:
		case <-r.Context().Done():
		}
	}))
	defer control.Close()
	bridge, err := auth.NewClient(control.URL, &http.Client{Timeout: 300 * time.Millisecond}, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := bridge.UserID(context.Background(), acceptanceRequest("anything")); err == nil {
		t.Fatal("the bridge answered while Python was blocked; the control proves nothing")
	}

	existing := oauth.issuePAT(t, "isolation-existing")
	warmUpStarted := time.Now()
	if warmUp := gateway.do(acceptanceRequest(existing)); warmUp.Code != http.StatusOK {
		// The elapsed time is what tells a 503 apart: the database phase gives
		// up at 500ms and the whole chain at 2s, so a failure at either bound
		// points at a different cause. Without it a CI failure here is a guess.
		t.Fatalf("warm-up status = %d after %s: %s",
			warmUp.Code, time.Since(warmUpStarted).Round(time.Millisecond), warmUp.Body.String())
	}
	for name, token := range map[string]string{
		// Same subject, same SDK cache entry: the warmest possible request.
		"existing user": existing,
		// No user row yet: the landing transaction runs inside the budget.
		"first-time user": oauth.issuePAT(t, "isolation-first-time"),
		// A known subject behind a new token: the user row is warm, the SDK
		// cache is not, so this request goes out to blade-oauth.
		"cold credential cache": oauth.issuePAT(t, "isolation-existing"),
	} {
		t.Run(name, func(t *testing.T) {
			started := time.Now()
			response := gateway.do(acceptanceRequest(token))
			if response.Code != http.StatusOK {
				t.Fatalf("status = %d body = %s", response.Code, response.Body.String())
			}
			if elapsed := time.Since(started); elapsed > auth.AuthenticationBudget {
				t.Fatalf("took %s, over the %s authentication budget", elapsed, auth.AuthenticationBudget)
			}
		})
	}
	if calls := gateway.whoami.Load(); calls != 0 {
		t.Fatalf("whoami calls = %d, want 0", calls)
	}
}

// §8.1 "冷请求": twenty concurrent first-time identities, none of which can use
// a cache, must all finish inside the 2 second authentication budget and must
// each land exactly one user.
func TestAcceptanceColdIdentitiesFinishInsideTheBudget(t *testing.T) {
	oauth := newFakeOAuth(t)
	// A healthy but not instant provider: this is the round trip the cold path
	// pays twice over (PAT verification, then the landing transaction).
	oauth.latency.Store(int64(20 * time.Millisecond))
	gateway := newAcceptanceGateway(t, oauth, &fakeLicense{}, nil, nil)

	const concurrency = 20
	tokens := make([]string, concurrency)
	for i := range tokens {
		tokens[i] = oauth.issuePAT(t, fmt.Sprintf("cold-%02d", i))
	}
	start := make(chan struct{})
	var wait, done sync.WaitGroup
	slowest := make([]time.Duration, concurrency)
	failures := make([]int, concurrency)
	bodies := make([]string, concurrency)
	wait.Add(concurrency)
	done.Add(concurrency)
	for i, token := range tokens {
		go func() {
			defer done.Done()
			wait.Done()
			<-start
			began := time.Now()
			response := gateway.do(acceptanceRequest(token))
			slowest[i], failures[i] = time.Since(began), response.Code
			bodies[i] = response.Body.String()
		}()
	}
	wait.Wait()
	close(start)
	done.Wait()

	for i, status := range failures {
		if status != http.StatusOK {
			t.Fatalf("request %d status = %d body = %s (took %s)", i, status, bodies[i], slowest[i])
		}
		if slowest[i] > auth.AuthenticationBudget {
			t.Fatalf("request %d took %s, over the %s budget", i, slowest[i], auth.AuthenticationBudget)
		}
	}
	if rows := gateway.userCount(t); rows != concurrency {
		t.Fatalf("users rows = %d, want %d distinct first-time users", rows, concurrency)
	}
	if calls := gateway.whoami.Load(); calls != 0 {
		t.Fatalf("whoami calls = %d, want 0", calls)
	}
}

// §8.1 "取消与过载": every overload exit keeps its status, stays retryable and
// leaves the login cookie alone; only a failed cookie credential clears its own.
func TestAcceptanceOverloadAndCookieContract(t *testing.T) {
	for name, tc := range map[string]struct {
		upstream   int
		cookie     bool
		wantStatus int
		wantRetry  bool
		wantClear  bool
	}{
		"provider overloaded":     {upstream: http.StatusTooManyRequests, wantStatus: http.StatusTooManyRequests, wantRetry: true},
		"provider unavailable":    {upstream: http.StatusServiceUnavailable, wantStatus: http.StatusServiceUnavailable, wantRetry: true},
		"invalid bearer":          {wantStatus: http.StatusUnauthorized},
		"invalid cookie":          {cookie: true, wantStatus: http.StatusUnauthorized, wantClear: true},
		"cookie during an outage": {cookie: true, upstream: http.StatusServiceUnavailable, wantStatus: http.StatusServiceUnavailable, wantRetry: true},
	} {
		t.Run(name, func(t *testing.T) {
			oauth := newFakeOAuth(t)
			gateway := newAcceptanceGateway(t, oauth, &fakeLicense{}, nil, nil)
			oauth.forcedStatus.Store(int64(tc.upstream))

			request := httptest.NewRequest(http.MethodGet, "/api/sessions", nil)
			token := bladeauth.PATPrefix + strings.Repeat("a", 32)
			if tc.cookie {
				request.Header.Set("Cookie", "blade_session="+token)
			} else {
				request.Header.Set("Authorization", "Bearer "+token)
			}
			response := gateway.do(request)
			if response.Code != tc.wantStatus {
				t.Fatalf("status = %d, want %d (body %s)", response.Code, tc.wantStatus, response.Body.String())
			}
			if retry := response.Header().Get("Retry-After"); tc.wantRetry != (retry != "") {
				t.Fatalf("Retry-After = %q, want present = %v", retry, tc.wantRetry)
			}
			if cleared := response.Header().Get("Set-Cookie"); tc.wantClear != (cleared != "") {
				t.Fatalf("Set-Cookie = %q, want present = %v", cleared, tc.wantClear)
			}
			if calls := gateway.whoami.Load(); calls != 0 {
				t.Fatalf("whoami calls = %d, want 0 even on failures", calls)
			}
		})
	}
}

// §8.1 "取消与过载": a client that goes away releases its waiter promptly, and
// the other waiters sharing that credential's single upstream call still get
// their answer.
func TestAcceptanceCancellationReleasesOnlyItsOwnWaiter(t *testing.T) {
	oauth := newFakeOAuth(t)
	oauth.latency.Store(int64(700 * time.Millisecond))
	gateway := newAcceptanceGateway(t, oauth, &fakeLicense{}, nil, nil)
	token := oauth.issuePAT(t, "cancellation")

	survivor := make(chan int, 1)
	go func() {
		survivor <- gateway.do(acceptanceRequest(token)).Code
	}()
	// Let the shared upstream call start before the second waiter joins it.
	time.Sleep(50 * time.Millisecond)

	ctx, cancel := context.WithCancel(context.Background())
	abandoned := make(chan time.Duration, 1)
	go func() {
		began := time.Now()
		gateway.do(acceptanceRequest(token).WithContext(ctx))
		abandoned <- time.Since(began)
	}()
	time.Sleep(50 * time.Millisecond)
	cancel()

	select {
	case elapsed := <-abandoned:
		if elapsed > time.Second {
			t.Fatalf("the cancelled request took %s to release", elapsed)
		}
	case <-time.After(time.Second):
		t.Fatal("the cancelled request did not release within a second")
	}
	select {
	case code := <-survivor:
		if code != http.StatusOK {
			t.Fatalf("the remaining waiter got %d after another was cancelled", code)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the remaining waiter never completed")
	}
}

// §8.1 "失效", local half: a key the deployment revoked locally is refused on
// the very next request, without waiting for any cache to expire.
func TestAcceptanceLocalKeyRevocationAppliesImmediately(t *testing.T) {
	oauth := newFakeOAuth(t)
	gateway := newAcceptanceGateway(t, oauth, &fakeLicense{}, nil, nil)
	token := oauth.issuePAT(t, "local-revocation")

	if code := gateway.do(acceptanceRequest(token)).Code; code != http.StatusOK {
		t.Fatalf("status = %d before revocation", code)
	}
	insertKey(t, gateway.store, token, "local-revocation", true)
	response := gateway.do(acceptanceRequest(token))
	if response.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401 on the next request after a local revocation", response.Code)
	}
	if oauth.patCalls.Load() == 0 {
		t.Fatal("the credential was never verified centrally; the local gate proves nothing on its own")
	}
}

// §8.1 "失效", the expiry boundary: verification keeps Python's 30 second clock
// tolerance, so a token that has just expired is still accepted while one past
// the tolerance is not. Neither outcome depends on a cache.
func TestAcceptanceExpiryToleranceMatchesPython(t *testing.T) {
	oauth := newFakeOAuth(t)
	gateway := newAcceptanceGateway(t, oauth, &fakeLicense{}, nil, nil)
	for name, tc := range map[string]struct {
		expired time.Duration
		want    int
	}{
		"inside the clock tolerance":  {expired: 10 * time.Second, want: http.StatusOK},
		"outside the clock tolerance": {expired: 5 * time.Minute, want: http.StatusUnauthorized},
	} {
		t.Run(name, func(t *testing.T) {
			token := oauth.issueExpiredJWT(t, "expiry-"+strings.ReplaceAll(name, " ", "-"), tc.expired)
			if code := gateway.do(acceptanceRequest(token)).Code; code != tc.want {
				t.Fatalf("status = %d, want %d for a token that expired %s ago", code, tc.want, tc.expired)
			}
		})
	}
}

// §8.1 "license": the real client, against a real HTTP license service. A cold
// process with no cache and an unreachable service refuses the request; it does
// not inherit Python's grace and does not clear the login cookie.
func TestAcceptanceLicenseGate(t *testing.T) {
	var checks atomic.Int64
	valid := atomic.Bool{}
	valid.Store(true)
	service := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		checks.Add(1)
		state := "invalid"
		if valid.Load() {
			state = "valid"
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"state": state, "validate": valid.Load()})
	}))
	defer service.Close()

	licenses := license.New(service.URL, "service-token")
	defer licenses.Close()
	oauth := newFakeOAuth(t)
	gateway := newAcceptanceGateway(t, oauth, licenses, nil, nil)
	token := oauth.issuePAT(t, "license-user")

	if code := gateway.do(acceptanceRequest(token)).Code; code != http.StatusOK {
		t.Fatalf("status = %d with a valid license", code)
	}
	if checks.Load() != 1 {
		t.Fatalf("license checks = %d, want one", checks.Load())
	}
	// A valid result is cached per token, so the second request does not go out.
	if code := gateway.do(acceptanceRequest(token)).Code; code != http.StatusOK {
		t.Fatalf("status = %d on the cached path", code)
	}
	if checks.Load() != 1 {
		t.Fatalf("license checks = %d, want the valid result to be reused", checks.Load())
	}

	t.Run("a restarted process with an unreachable service refuses", func(t *testing.T) {
		service.Close()
		// A new client is what a Go restart looks like: no cache, no grace
		// inherited from Python.
		restarted := license.New(service.URL, "service-token")
		defer restarted.Close()
		gateway.chain.license = restarted
		response := gateway.do(acceptanceRequest(token))
		if response.Code != http.StatusForbidden {
			t.Fatalf("status = %d, want 403 with no cached license and no service", response.Code)
		}
		if response.Header().Get("Set-Cookie") != "" {
			t.Fatal("a license refusal must not clear the login cookie")
		}
	})
}
