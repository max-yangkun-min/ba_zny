package server

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"

	"github.com/blade-hq/blade-agent/ba/internal/admission"
	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/db"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/host/users"
	"github.com/blade-hq/blade-agent/ba/internal/license"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
	_ "modernc.org/sqlite"
)

func authChainStore(t *testing.T) *users.Store {
	t.Helper()
	dsn, err := db.SQLiteDSN(filepath.Join(t.TempDir(), ".sessions.db"))
	if err != nil {
		t.Fatal(err)
	}
	database, err := sql.Open("sqlite", dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { database.Close() })
	for _, statement := range []string{
		`CREATE TABLE users(id TEXT PRIMARY KEY,username TEXT NOT NULL UNIQUE,password_hash TEXT NOT NULL DEFAULT '',avatar_url TEXT,display_name TEXT,org_id TEXT,created_at TEXT NOT NULL)`,
		`CREATE TABLE oauth_accounts(id INTEGER PRIMARY KEY,user_id TEXT NOT NULL,provider TEXT NOT NULL,provider_user_id TEXT NOT NULL,union_id TEXT,provider_username TEXT,avatar_url TEXT,created_at TEXT NOT NULL,UNIQUE(provider,provider_user_id))`,
		`CREATE TABLE user_api_keys(id TEXT PRIMARY KEY,user_id TEXT,key_hash TEXT UNIQUE,revoked_at TEXT,last_used_at TEXT)`,
	} {
		if _, err := database.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	return &users.Store{DB: database}
}

type fakeVerifier struct {
	claims *bladeauth.Claims
	err    error
	calls  atomic.Int32
}

func (f *fakeVerifier) Verify(_ context.Context, credential auth.Credential) (*auth.VerifiedCredential, error) {
	f.calls.Add(1)
	if f.err != nil {
		return nil, f.err
	}
	return &auth.VerifiedCredential{Credential: credential, Claims: f.claims, Kind: "jwt"}, nil
}

type fakeLicense struct {
	err   error
	calls atomic.Int32
}

func (f *fakeLicense) Require(context.Context, string) error {
	f.calls.Add(1)
	return f.err
}

func claimsFor(sub string) *bladeauth.Claims {
	return &bladeauth.Claims{Sub: sub, PreferredUsername: sub, Name: sub + " display"}
}

func newTestChain(t *testing.T, verifier credentialVerifier, licenses licenseChecker) (*localAuthChain, *users.Store) {
	t.Helper()
	store := authChainStore(t)
	return newLocalAuthChain(verifier, store, licenses, "blade_session"), store
}

func bearer(token string) *http.Request {
	request := httptest.NewRequest(http.MethodGet, "/api/sessions", nil)
	request.Header.Set("Authorization", "Bearer "+token)
	return request
}

func upstreamStatus(t *testing.T, err error) (int, http.Header) {
	t.Helper()
	var upstream *auth.UpstreamError
	if !errors.As(err, &upstream) {
		t.Fatalf("error is not an *auth.UpstreamError: %v", err)
	}
	return upstream.Status, upstream.Header
}

// A verified subject becomes a BA user row, and the same subject keeps
// resolving to that row instead of creating another one.
func TestLocalChainLandsTheVerifiedSubjectOnce(t *testing.T) {
	chain, store := newTestChain(t, &fakeVerifier{claims: claimsFor("subject-1")}, &fakeLicense{})

	first, err := chain.ResolveUserID(context.Background(), bearer("token"), false)
	if err != nil {
		t.Fatal(err)
	}
	second, err := chain.ResolveUserID(context.Background(), bearer("token"), false)
	if err != nil {
		t.Fatal(err)
	}
	if first == "" || first != second {
		t.Fatalf("resolved %q then %q, want one stable BA id", first, second)
	}

	var rows int
	if err := store.DB.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&rows); err != nil || rows != 1 {
		t.Fatalf("users rows = %d err=%v, want exactly one", rows, err)
	}
	var bound string
	if err := store.DB.QueryRow(
		`SELECT user_id FROM oauth_accounts WHERE provider='casdoor' AND provider_user_id='subject-1'`,
	).Scan(&bound); err != nil || bound != first {
		t.Fatalf("binding = %q err=%v, want %q", bound, err, first)
	}
}

// The contract is explicit that keeping the AdmitVerifiedUser call is not
// evidence on its own: with no lease in the context it returns true. This test
// holds a real lease and shows the registration is consulted — a lease already
// bound to one user refuses a different one.
func TestLocalChainRegistersTheVerifiedUserAgainstARealLease(t *testing.T) {
	chain, _ := newTestChain(t, &fakeVerifier{claims: claimsFor("subject-b")}, &fakeLicense{})
	budgets := admission.New()

	var checked bool
	handler := budgets.Handler(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		checked = true
		if !admission.AdmitVerifiedUser(r.Context(), "another-user") {
			t.Fatal("the lease refused its first user")
		}
		_, err := chain.ResolveUserID(r.Context(), r, false)
		status, header := upstreamStatus(t, err)
		if status != http.StatusTooManyRequests {
			t.Fatalf("status = %d, want 429 from the verified-user registration", status)
		}
		if header.Get("Retry-After") == "" {
			t.Fatal("a capacity rejection must stay retryable")
		}
	}))
	handler.ServeHTTP(httptest.NewRecorder(), bearer("token"))
	if !checked {
		t.Fatal("the admission wrapper never ran the request")
	}
}

// The negative control for the test above: without the router's wrapper there
// is no lease, the registration trivially succeeds, and the call proves
// nothing. Keeping this explicit is why the test above uses a real lease.
func TestLocalChainWithoutALeaseIsNotEvidenceOfProtection(t *testing.T) {
	chain, _ := newTestChain(t, &fakeVerifier{claims: claimsFor("subject-c")}, &fakeLicense{})

	if !admission.AdmitVerifiedUser(context.Background(), "any-user") {
		t.Fatal("expected a lease-free context to admit unconditionally")
	}
	if _, err := chain.ResolveUserID(context.Background(), bearer("token"), false); err != nil {
		t.Fatalf("unexpected rejection without a lease: %v", err)
	}
}

// License is checked after the identity is established, never instead of it,
// and a denial is a 403 that leaves the login cookie alone.
func TestLocalChainChecksLicenseAfterLanding(t *testing.T) {
	licenses := &fakeLicense{err: license.ErrDenied}
	chain, store := newTestChain(t, &fakeVerifier{claims: claimsFor("subject-d")}, licenses)

	_, err := chain.ResolveUserID(context.Background(), bearer("token"), false)
	status, header := upstreamStatus(t, err)
	if status != http.StatusForbidden {
		t.Fatalf("status = %d, want 403 for a denied license", status)
	}
	if header.Get("Set-Cookie") != "" {
		t.Fatal("a license denial must not clear the login cookie")
	}
	if licenses.calls.Load() != 1 {
		t.Fatalf("license consulted %d times, want once", licenses.calls.Load())
	}
	var rows int
	if err := store.DB.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&rows); err != nil || rows != 1 {
		t.Fatalf("users rows = %d err=%v; the license gate must run after user landing", rows, err)
	}
}

func insertKey(t *testing.T, store *users.Store, token, userID string, revoked bool) {
	t.Helper()
	sum := sha256.Sum256([]byte(token))
	revokedAt := any(nil)
	if revoked {
		revokedAt = "2026-01-01T00:00:00+00:00"
	}
	if _, err := store.DB.Exec(
		`INSERT INTO user_api_keys(id,user_id,key_hash,revoked_at) VALUES(?,?,?,?)`,
		"key-1", userID, hex.EncodeToString(sum[:]), revokedAt,
	); err != nil {
		t.Fatal(err)
	}
}

// A centrally valid PAT that the local table has revoked must be refused on the
// next request, while one with no local row at all stays usable.
func TestLocalChainAppliesLocalKeyState(t *testing.T) {
	token := bladeauth.PATPrefix + "abcdef"

	t.Run("no local record stays valid", func(t *testing.T) {
		chain, _ := newTestChain(t, &fakeVerifier{claims: claimsFor("subject-e")}, &fakeLicense{})
		if _, err := chain.ResolveUserID(context.Background(), bearer(token), false); err != nil {
			t.Fatalf("an externally issued key was rejected: %v", err)
		}
	})

	t.Run("revoked record is refused", func(t *testing.T) {
		verifier := &fakeVerifier{claims: claimsFor("subject-f")}
		chain, store := newTestChain(t, verifier, &fakeLicense{})
		insertKey(t, store, token, "someone", true)

		_, err := chain.ResolveUserID(context.Background(), bearer(token), false)
		status, _ := upstreamStatus(t, err)
		if status != http.StatusUnauthorized {
			t.Fatalf("status = %d, want 401 for a locally revoked key", status)
		}
		var rows int
		if err := store.DB.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&rows); err != nil || rows != 0 {
			t.Fatalf("users rows = %d err=%v; a revoked key must not land a user", rows, err)
		}
	})

	t.Run("live record is accepted", func(t *testing.T) {
		chain, store := newTestChain(t, &fakeVerifier{claims: claimsFor("subject-g")}, &fakeLicense{})
		insertKey(t, store, token, "someone", false)
		if _, err := chain.ResolveUserID(context.Background(), bearer(token), false); err != nil {
			t.Fatalf("a live key was rejected: %v", err)
		}
	})
}

// Every failure the chain itself maps, in one place. The verifier owns E1/E3/E4
// for the credential itself and is covered by its own package.
func TestLocalChainErrorMapping(t *testing.T) {
	for name, tc := range map[string]struct {
		request    *http.Request
		verifier   *fakeVerifier
		licenses   *fakeLicense
		wantStatus int
		wantRetry  bool
	}{
		"no credential": {
			request:    httptest.NewRequest(http.MethodGet, "/api/sessions", nil),
			verifier:   &fakeVerifier{claims: claimsFor("unused")},
			wantStatus: http.StatusUnauthorized,
		},
		"verifier rejection passes through": {
			request:    bearer("token"),
			verifier:   &fakeVerifier{err: &auth.UpstreamError{Status: http.StatusServiceUnavailable, Header: http.Header{"Retry-After": []string{"7"}}}},
			wantStatus: http.StatusServiceUnavailable,
			wantRetry:  true,
		},
		"license busy is retryable": {
			request:    bearer("token"),
			verifier:   &fakeVerifier{claims: claimsFor("subject-busy")},
			licenses:   &fakeLicense{err: license.ErrBusy},
			wantStatus: http.StatusServiceUnavailable,
			wantRetry:  true,
		},
		"license transport failure is not a 401": {
			request:    bearer("token"),
			verifier:   &fakeVerifier{claims: claimsFor("subject-net")},
			licenses:   &fakeLicense{err: errors.New("dial failed")},
			wantStatus: http.StatusServiceUnavailable,
		},
	} {
		t.Run(name, func(t *testing.T) {
			licenses := tc.licenses
			if licenses == nil {
				licenses = &fakeLicense{}
			}
			chain, _ := newTestChain(t, tc.verifier, licenses)
			_, err := chain.ResolveUserID(context.Background(), tc.request, false)
			status, header := upstreamStatus(t, err)
			if status != tc.wantStatus {
				t.Fatalf("status = %d, want %d", status, tc.wantStatus)
			}
			if tc.wantRetry && header.Get("Retry-After") == "" {
				t.Fatal("expected the response to stay retryable")
			}
		})
	}
}

// A malformed explicit credential must not fall back to a valid cookie: the
// selection rule is what stops one user's URL token from being answered as
// another user's session.
func TestLocalChainDoesNotFallBackFromAFailedExplicitCredential(t *testing.T) {
	verifier := &fakeVerifier{err: &auth.UpstreamError{Status: http.StatusUnauthorized, Detail: "Unauthorized"}}
	chain, _ := newTestChain(t, verifier, &fakeLicense{})

	request := httptest.NewRequest(http.MethodGet, "/api/sessions?token=explicit", nil)
	request.Header.Set("Cookie", "blade_session=a-valid-looking-cookie")
	_, err := chain.ResolveUserID(context.Background(), request, true)
	status, _ := upstreamStatus(t, err)
	if status != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", status)
	}
	if verifier.calls.Load() != 1 {
		t.Fatalf("verifier called %d times, want exactly one credential attempt", verifier.calls.Load())
	}
}

// A URL token is only read where the route opted in; otherwise the request is
// unauthenticated even though the query string carries one.
func TestLocalChainHonoursTheQueryTokenOptIn(t *testing.T) {
	verifier := &fakeVerifier{claims: claimsFor("subject-query")}
	chain, _ := newTestChain(t, verifier, &fakeLicense{})
	request := httptest.NewRequest(http.MethodGet, "/api/sessions?token=explicit", nil)

	if _, err := chain.ResolveUserID(context.Background(), request, false); err == nil {
		t.Fatal("a route that does not accept URL tokens must not authenticate one")
	}
	if verifier.calls.Load() != 0 {
		t.Fatal("the query token reached the verifier on a route that forbids it")
	}
	if _, err := chain.ResolveUserID(context.Background(), request, true); err != nil {
		t.Fatalf("the opted-in route rejected its URL token: %v", err)
	}
}

// The username fallback order and the profile fields must match the Python
// provisioner, otherwise a user landing through Go and the same user logging in
// through Python would disagree.
func TestIdentityFromClaimsMatchesThePythonProvisioner(t *testing.T) {
	for name, tc := range map[string]struct {
		claims       bladeauth.Claims
		wantUsername string
	}{
		"preferred username wins":    {bladeauth.Claims{Sub: "s", PreferredUsername: "p", Name: "n", Email: "e"}, "p"},
		"name is next":               {bladeauth.Claims{Sub: "s", Name: "n", Email: "e"}, "n"},
		"then email":                 {bladeauth.Claims{Sub: "s", Email: "e"}, "e"},
		"subject is the last resort": {bladeauth.Claims{Sub: "s"}, "s"},
	} {
		t.Run(name, func(t *testing.T) {
			identity := identityFromClaims(&tc.claims)
			if identity.Username != tc.wantUsername {
				t.Fatalf("username = %q, want %q", identity.Username, tc.wantUsername)
			}
			if identity.Provider != "casdoor" || identity.Subject != tc.claims.Sub {
				t.Fatalf("binding key = (%q,%q)", identity.Provider, identity.Subject)
			}
			if !identity.SyncDisplayName {
				t.Fatal("Python always passes display_name, so it always syncs")
			}
		})
	}

	t.Run("an absent picture leaves the stored avatar alone", func(t *testing.T) {
		if identityFromClaims(&bladeauth.Claims{Sub: "s"}).AvatarURL != nil {
			t.Fatal("an empty picture must not be sent as a value to overwrite with")
		}
		identity := identityFromClaims(&bladeauth.Claims{Sub: "s", Picture: "http://example.invalid/a.png"})
		if identity.AvatarURL == nil || *identity.AvatarURL != "http://example.invalid/a.png" {
			t.Fatalf("avatar = %v", identity.AvatarURL)
		}
	})
}

// The point of the whole work package: once the resolver is installed, a
// request no longer reaches Python. The bridge upstream counts its calls.
func TestClientWithResolverNeverCallsWhoami(t *testing.T) {
	var whoami atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		whoami.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"user_id":"from-python"}`))
	}))
	defer upstream.Close()
	client, err := auth.NewClient(upstream.URL, upstream.Client(), 0)
	if err != nil {
		t.Fatal(err)
	}

	if _, err := client.UserID(context.Background(), bearer("token")); err != nil {
		t.Fatal(err)
	}
	if whoami.Load() != 1 {
		t.Fatalf("bridge calls = %d, want the bridge to answer while the switch is closed", whoami.Load())
	}

	chain, _ := newTestChain(t, &fakeVerifier{claims: claimsFor("subject-local")}, &fakeLicense{})
	client.UseIdentityResolver(chain)

	userID, err := client.UserID(context.Background(), bearer("token"))
	if err != nil {
		t.Fatal(err)
	}
	if userID == "from-python" {
		t.Fatal("the resolver was installed but Python still answered")
	}
	if whoami.Load() != 1 {
		t.Fatalf("bridge calls = %d, want no further calls after the switch", whoami.Load())
	}
}

// Every middleware reaches identity through the same client method, so the
// switch must take effect for all of them without touching their code.
func TestInstalledResolverAppliesToEveryMiddleware(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, _ *http.Request) {
		t.Error("a middleware still reached the Python bridge")
	}))
	defer upstream.Close()
	client, err := auth.NewClient(upstream.URL, upstream.Client(), 0)
	if err != nil {
		t.Fatal(err)
	}
	chain, _ := newTestChain(t, &fakeVerifier{err: &auth.UpstreamError{Status: http.StatusForbidden, Detail: "denied by the local chain"}}, &fakeLicense{})
	client.UseIdentityResolver(chain)

	database := sessionHandlerDB(t)
	never := http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Fatal("business handler ran after an authentication rejection")
	})
	for name, handler := range map[string]http.Handler{
		"collection":  auth.RequireAuthenticated(client, never),
		"readable":    auth.RequireReadableSession(client, database, never),
		"owned":       auth.RequireOwnedSession(client, database, never),
		"query token": auth.RequireReadableSessionWithQueryToken(client, database, never),
	} {
		t.Run(name, func(t *testing.T) {
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, bearer("token"))
			if response.Code != http.StatusForbidden {
				t.Fatalf("status = %d, want the local chain's 403", response.Code)
			}
			if !strings.Contains(response.Body.String(), "denied by the local chain") {
				t.Fatalf("body = %s", response.Body.String())
			}
		})
	}
}

// The assembly path is behind useLocalAuthChain, so without this test it would
// first run on the day of the cut-over. Mock mode lets the real SDK verifier and
// the real landing transaction run here; only the license client is replaced,
// because it would need a license service to answer.
func TestBuildLocalAuthChainAssemblesAWorkingChain(t *testing.T) {
	root := t.TempDir()
	configs := filepath.Join(root, "configs")
	if err := os.Mkdir(configs, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(configs, "users.yaml"),
		[]byte("users:\n  - sub: '-1'\n    name: First\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(configs, "oauth_config.yaml"), []byte(`config_version: 2
oauth:
  client_id: ba
  client_secret: test
  mock: true
  mock_users_file: users.yaml
cookie:
  secure: false
`), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("OAUTH_CONFIG_YAML_PATH", "")
	t.Setenv("OAUTH_CONFIG_YAML_DEFAULT_PATH", "")

	store := authChainStore(t)
	var seq int
	var name, path string
	if err := store.DB.QueryRow("PRAGMA database_list").Scan(&seq, &name, &path); err != nil {
		t.Fatal(err)
	}
	if _, err := store.DB.Exec(`CREATE TABLE alembic_version(version_num TEXT); INSERT INTO alembic_version VALUES('` + db.RequiredRevision + `')`); err != nil {
		t.Fatal(err)
	}
	store.DB.SetMaxOpenConns(1)
	chain, oauth, closeChain, err := buildLocalAuthChain(context.Background(), root, store.DB, sessions.SQLite, db.Options{Workspace: filepath.Dir(path)})
	if err != nil {
		t.Fatal(err)
	}
	defer closeChain()
	if chain.cookieName == "" {
		t.Fatal("the chain must read its cookie name from the deployment configuration")
	}
	if oauth.OAuth.ClientID != "ba" {
		t.Fatalf("returned configuration = %+v, want the loaded deployment config", oauth.OAuth)
	}
	chain.license = &fakeLicense{}

	userID, err := chain.ResolveUserID(context.Background(), bearer(bladeauth.PATPrefix+"-1"), false)
	if err != nil {
		t.Fatalf("the assembled chain rejected a configured mock identity: %v", err)
	}
	var bound string
	if err := store.DB.QueryRow(
		`SELECT user_id FROM oauth_accounts WHERE provider='casdoor' AND provider_user_id='-1'`,
	).Scan(&bound); err != nil || bound != userID {
		t.Fatalf("binding = %q err=%v, want %q", bound, err, userID)
	}
	if _, err := chain.ResolveUserID(context.Background(), bearer(bladeauth.PATPrefix+"unknown"), false); err == nil {
		t.Fatal("an unconfigured mock identity was accepted")
	}
	// A busy business pool must not prevent an existing user from authenticating.
	conn, err := store.DB.Conn(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	if _, err := store.Resolve(ctx, identityFromClaims(&bladeauth.Claims{Sub: "-1", Name: "First"})); !errors.Is(err, users.ErrBusy) {
		t.Fatalf("shared pool did not reproduce the busy identity lookup: %v", err)
	}
	ctx, cancel = context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if id, err := chain.ResolveUserID(ctx, bearer(bladeauth.PATPrefix+"-1"), false); err != nil || id != userID {
		t.Fatalf("isolated identity pool failed while business pool was held: id=%q err=%v", id, err)
	}
}

func TestAnonymousCapabilitySkipsAccountVerificationButKeepsLicense(t *testing.T) {
	verifier := &fakeVerifier{claims: claimsFor("account")}
	licenses := &fakeLicense{}
	chain, store := newTestChain(t, verifier, licenses)
	id := "00112233-4455-4677-8899-aabbccddeeff"
	owner := "anonymous-" + id
	if _, err := store.DB.Exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY,user_id TEXT); CREATE TABLE anonymous_sessions(session_id TEXT PRIMARY KEY,created_by TEXT); INSERT INTO sessions VALUES(?,?); INSERT INTO anonymous_sessions VALUES(?,'creator')`, id, owner, id); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest("GET", "/api/sessions/"+id+"/messages", nil)
	req.Header.Set("Authorization", "Bearer ba-anonymous-"+id)
	got, err := chain.ResolveUserID(context.Background(), req, false)
	if err != nil || got != owner {
		t.Fatalf("got=%s err=%v", got, err)
	}
	if verifier.calls.Load() != 0 || licenses.calls.Load() != 1 {
		t.Fatal("wrong authentication/license path")
	}
	req = httptest.NewRequest("POST", "/api/sessions", nil)
	req.Header.Set("Authorization", "Bearer ba-anonymous-"+id)
	if _, err := chain.ResolveUserID(context.Background(), req, false); err == nil {
		t.Fatal("capability created a session")
	}
	licenses.err = errors.New("license expired")
	req = httptest.NewRequest("GET", "/api/sessions/"+id, nil)
	req.Header.Set("Authorization", "Bearer ba-anonymous-"+id)
	if _, err := chain.ResolveUserID(context.Background(), req, false); err == nil {
		t.Fatal("license bypassed")
	}
}

func TestPurposeCredentialAuthenticationKeepsRuntimeOutOfCredentialEndpoints(t *testing.T) {
	verifier := &fakeVerifier{claims: claimsFor("purpose-user")}
	chain, _ := newTestChain(t, verifier, nil)
	chain.purposeKey = []byte(strings.Repeat("k", 32))
	token, err := serviceauth.SealCredential(chain.purposeKey, "runtime", "sk-blade-v3-underlying", time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"/api/user/api-keys", "/api/auth/subaccounts/child/credential", "/api/auth/token"} {
		req := bearer(token)
		req.URL.Path = path
		_, err = chain.ResolveUserID(context.Background(), req, false)
		var denied *auth.UpstreamError
		if !errors.As(err, &denied) || denied.Status != 403 {
			t.Fatalf("%s: %v", path, err)
		}
	}
	req := bearer(token)
	if _, err = chain.ResolveUserID(context.Background(), req, false); err != nil {
		t.Fatal(err)
	}
}

func TestExtensionOwnerEnvelopeAttestsInteractiveInputWithoutPromotingPATs(t *testing.T) {
	for _, purpose := range []string{"owner", "backend", "runtime", ""} {
		t.Run(purpose, func(t *testing.T) {
			verifier := &fakeVerifier{claims: claimsFor("extension-owner")}
			chain, _ := newTestChain(t, verifier, nil)
			chain.purposeKey = []byte(strings.Repeat("k", 32))
			token := "sk-blade-v3-shared"
			var err error
			if purpose != "" {
				token, err = serviceauth.SealCredential(chain.purposeKey, purpose, token, time.Now().Add(time.Hour))
				if err != nil {
					t.Fatal(err)
				}
			}
			req := bearer(token)
			req.URL.Path = "/api/sessions"
			if _, err = chain.ResolveUserID(context.Background(), req, false); err != nil {
				t.Fatal(err)
			}
			trusted, _ := req.Context().Value(authenticatedOwnerCredentialKey{}).(bool)
			if trusted != (purpose == "owner") {
				t.Fatalf("purpose=%s trusted owner=%v", purpose, trusted)
			}
			if backendCredential(req, chain.purposeKey) != (purpose == "owner" || purpose == "backend") {
				t.Fatal("incorrect approval authority", purpose)
			}
		})
	}
}

func TestRuntimeCannotWriteConnectorSettings(t *testing.T) {
	for _, purpose := range []string{"runtime", "backend", "owner"} {
		for _, path := range []string{"/api/connectors/connector.builtin.feishu/rules", "/api/connectors/connector.builtin.feishu/push-settings/"} {
			for _, method := range []string{http.MethodGet, http.MethodPut} {
				t.Run(purpose+method+path, func(t *testing.T) {
					chain, _ := newTestChain(t, &fakeVerifier{claims: claimsFor("settings-owner")}, nil)
					chain.purposeKey = []byte(strings.Repeat("k", 32))
					token, err := serviceauth.SealCredential(chain.purposeKey, purpose, "settings-token", time.Now().Add(time.Hour))
					if err != nil {
						t.Fatal(err)
					}
					req := bearer(token)
					req.Method = method
					req.URL.Path = path
					_, err = chain.ResolveUserID(context.Background(), req, false)
					denied := purpose == "runtime" && method == http.MethodPut
					if denied {
						var upstream *auth.UpstreamError
						if !errors.As(err, &upstream) || upstream.Status != 403 {
							t.Fatalf("write not denied: %v", err)
						}
					} else if err != nil {
						t.Fatal(err)
					}
				})
			}
		}
	}
}
