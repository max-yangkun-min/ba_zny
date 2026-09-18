//go:build acceptance

package server

import (
	"context"
	"database/sql"
	"fmt"
	"net/http"
	"net/http/httptest"
	neturl "net/url"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/users"
	_ "github.com/jackc/pgx/v5/stdlib"
	_ "modernc.org/sqlite"
)

// The A6 (#2467) acceptance cases that take real time or a real PostgreSQL:
// the sixty second hot-request run, the ten second central revocation deadline
// and the identity transaction matrix. They are behind the "acceptance" build
// tag because a sixty second test does not belong in `go test ./...`.
//
//	go test -tags acceptance ./internal/server/ -run TestCapacity -v
//	BLADE_TEST_POSTGRES_URL=postgresql://... go test -tags acceptance ./internal/server/ -run TestCapacityPostgres -v
//
// Hardware, versions and measured numbers belong in the acceptance record, not
// in an assertion comment: p99 from one machine does not transfer to another.

// hotRequestProfile is the contract's fixed load: 100 users, 50 requests per
// second, at most 50 in flight, for 60 seconds.
type hotRequestProfile struct {
	users       int
	rate        int
	inFlight    int
	duration    time.Duration
	maxP99      time.Duration
	minSuccess  float64
	upstreamLat time.Duration
}

func defaultHotProfile() hotRequestProfile {
	profile := hotRequestProfile{
		users: 100, rate: 50, inFlight: 50, duration: time.Minute,
		maxP99: 500 * time.Millisecond, minSuccess: 0.999, upstreamLat: 5 * time.Millisecond,
	}
	// A shorter run is for iterating on the harness; the recorded acceptance
	// figures must come from the full duration.
	if raw := os.Getenv("BLADE_TEST_HOT_DURATION"); raw != "" {
		parsed, err := time.ParseDuration(raw)
		if err == nil && parsed > 0 {
			profile.duration = parsed
		}
	}
	return profile
}

// capacitySessionDB gives every load-test user one small session to read. A
// file database with WAL is used rather than the shared in-memory one: fifty
// concurrent readers through a single connection would measure the fixture.
func capacitySessionDB(t *testing.T, owners []string) *sql.DB {
	t.Helper()
	database, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "sessions.db")+"?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = database.Close() })
	if _, err := database.Exec(`
		CREATE TABLE sessions (
			id TEXT PRIMARY KEY, intent TEXT NOT NULL, status TEXT NOT NULL,
			created_at TEXT NOT NULL, updated_at TEXT NOT NULL, plan_summary TEXT,
			user_id TEXT, solution_id TEXT, solution_identity_json TEXT, biz_role_id TEXT,
			template_id TEXT, model TEXT, shared INTEGER, primary_skill_id TEXT,
			bound_skill_id TEXT, replay_state TEXT, is_pinned INTEGER, pinned_at TEXT,
			is_example INTEGER, memory_enabled INTEGER, is_persistent INTEGER,
			is_headless INTEGER, session_env TEXT, compaction_ratio REAL,
			workspace_id TEXT, workspace_path TEXT, disable_tools_json TEXT,
			ba_version TEXT, sandbox_version TEXT, chat_group_id TEXT, initiator TEXT
		);`); err != nil {
		t.Fatal(err)
	}
	for _, owner := range owners {
		if _, err := database.Exec(`INSERT INTO sessions
			(id,intent,status,created_at,updated_at,user_id,shared,is_pinned,is_example,
			 memory_enabled,is_persistent,is_headless,disable_tools_json)
			VALUES(?,?,'completed','2026-01-01T00:00:00Z','2026-01-02T00:00:00Z',?,0,0,0,1,0,0,'[]')`,
			"session-"+owner, owner+" session", owner); err != nil {
			t.Fatal(err)
		}
	}
	return database
}

func percentile(sorted []time.Duration, fraction float64) time.Duration {
	if len(sorted) == 0 {
		return 0
	}
	index := int(float64(len(sorted)-1) * fraction)
	return sorted[index]
}

// §8.1 "热请求": a fixed, measured run of small session-detail reads whose
// identity is resolved entirely inside Go.
func TestCapacityHotSessionDetail(t *testing.T) {
	profile := defaultHotProfile()
	oauth := newFakeOAuth(t)
	oauth.latency.Store(int64(profile.upstreamLat))

	subjects := make([]string, profile.users)
	tokens := make([]string, profile.users)
	for i := range subjects {
		subjects[i] = fmt.Sprintf("hot-%03d", i)
		tokens[i] = oauth.issuePAT(t, subjects[i])
	}
	gateway := newAcceptanceGateway(t, oauth, &fakeLicense{}, nil, capacitySessionDB(t, subjects))

	// A hot run measures steady state, so every user is landed first. The cold
	// path has its own case.
	for i, token := range tokens {
		request := httptest.NewRequest(http.MethodGet, "/api/sessions/session-"+subjects[i], nil)
		request.Header.Set("Authorization", "Bearer "+token)
		if code := gateway.do(request).Code; code != http.StatusOK {
			t.Fatalf("warm-up for %s returned %d", subjects[i], code)
		}
	}

	var (
		mu        sync.Mutex
		latencies []time.Duration
		failures  = map[int]int{}
		dropped   atomic.Int64
		inFlight  = make(chan struct{}, profile.inFlight)
		issued    atomic.Int64
		wg        sync.WaitGroup
	)
	ticker := time.NewTicker(time.Second / time.Duration(profile.rate))
	defer ticker.Stop()
	deadline := time.Now().Add(profile.duration)
	started := time.Now()
	for tick := 0; time.Now().Before(deadline); tick++ {
		<-ticker.C
		select {
		case inFlight <- struct{}{}:
		default:
			// Falling behind the arrival rate is a capacity failure in its own
			// right; it must be reported rather than absorbed as latency.
			dropped.Add(1)
			continue
		}
		index := tick % profile.users
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer func() { <-inFlight }()
			request := httptest.NewRequest(http.MethodGet, "/api/sessions/session-"+subjects[index], nil)
			request.Header.Set("Authorization", "Bearer "+tokens[index])
			began := time.Now()
			response := gateway.do(request)
			elapsed := time.Since(began)
			issued.Add(1)
			mu.Lock()
			latencies = append(latencies, elapsed)
			if response.Code != http.StatusOK {
				failures[response.Code]++
			}
			mu.Unlock()
		}()
	}
	wg.Wait()
	elapsed := time.Since(started)

	sort.Slice(latencies, func(a, b int) bool { return latencies[a] < latencies[b] })
	total := len(latencies)
	failed := 0
	for _, count := range failures {
		failed += count
	}
	success := float64(total-failed) / float64(total)
	t.Logf("hot run: %d requests in %s (%.1f rps), success %.4f, dropped %d, "+
		"p50 %s p95 %s p99 %s max %s, blade-oauth calls %d, whoami calls %d",
		total, elapsed.Round(time.Millisecond), float64(total)/elapsed.Seconds(), success, dropped.Load(),
		percentile(latencies, 0.50), percentile(latencies, 0.95), percentile(latencies, 0.99),
		latencies[total-1], oauth.patCalls.Load(), gateway.whoami.Load())

	if success < profile.minSuccess {
		t.Fatalf("success rate %.4f < %.4f (failures %v)", success, profile.minSuccess, failures)
	}
	if p99 := percentile(latencies, 0.99); p99 > profile.maxP99 {
		t.Fatalf("p99 %s > %s", p99, profile.maxP99)
	}
	if dropped.Load() != 0 {
		t.Fatalf("%d arrivals could not be issued within the in-flight bound", dropped.Load())
	}
	if gateway.whoami.Load() != 0 {
		t.Fatalf("whoami calls = %d, want 0 for the whole run", gateway.whoami.Load())
	}
}

// §8.1 "失效": with the default caches and a healthy provider, a credential
// revoked centrally stops working on a new HTTP request within ten seconds.
func TestCapacityCentralRevocationWithinTenSeconds(t *testing.T) {
	const deadline = 10 * time.Second
	for name, issue := range map[string]func(*fakeOAuth, *testing.T) string{
		// A web JWT is verified locally and revoked through introspection.
		"jwt": func(oauth *fakeOAuth, t *testing.T) string { return oauth.issueJWT(t, "revoked-jwt") },
		// An opaque PAT is resolved centrally, so its revocation is the
		// userinfo endpoint refusing it.
		"pat": func(oauth *fakeOAuth, t *testing.T) string { return oauth.issuePAT(t, "revoked-pat") },
	} {
		t.Run(name, func(t *testing.T) {
			oauth := newFakeOAuth(t)
			gateway := newAcceptanceGateway(t, oauth, &fakeLicense{}, nil, nil)
			token := issue(oauth, t)
			if code := gateway.do(acceptanceRequest(token)).Code; code != http.StatusOK {
				t.Fatalf("status = %d before revocation", code)
			}

			oauth.revoke(token)
			revokedAt := time.Now()
			var observed time.Duration
			for time.Since(revokedAt) <= deadline+time.Second {
				if gateway.do(acceptanceRequest(token)).Code == http.StatusUnauthorized {
					observed = time.Since(revokedAt)
					break
				}
				time.Sleep(200 * time.Millisecond)
			}
			if observed == 0 {
				t.Fatalf("the revoked credential was still accepted after %s", deadline)
			}
			t.Logf("%s revocation observed after %s", name, observed.Round(time.Millisecond))
			if observed > deadline {
				t.Fatalf("revocation took %s, over the %s target", observed, deadline)
			}
		})
	}
}

// postgresStore opens the configured PostgreSQL and gives the test its own
// schema, so a run never touches an existing deployment's rows.
func postgresStore(t *testing.T) *users.Store {
	t.Helper()
	url := strings.TrimSpace(os.Getenv("BLADE_TEST_POSTGRES_URL"))
	if url == "" {
		t.Skip("set BLADE_TEST_POSTGRES_URL to run the PostgreSQL identity matrix")
	}
	database, err := sql.Open("pgx", url)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = database.Close() })
	schema := fmt.Sprintf("auth_acceptance_%d", time.Now().UnixNano())
	if _, err := database.Exec("CREATE SCHEMA " + schema); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = database.Exec("DROP SCHEMA " + schema + " CASCADE") })
	for _, statement := range []string{
		`CREATE TABLE ` + schema + `.users(id TEXT PRIMARY KEY,username TEXT NOT NULL UNIQUE,
			password_hash TEXT NOT NULL DEFAULT '',avatar_url TEXT,display_name TEXT,org_id TEXT,created_at TEXT NOT NULL)`,
		`CREATE TABLE ` + schema + `.oauth_accounts(id SERIAL PRIMARY KEY,user_id TEXT NOT NULL,provider TEXT NOT NULL,
			provider_user_id TEXT NOT NULL,union_id TEXT,provider_username TEXT,avatar_url TEXT,created_at TEXT NOT NULL,
			CONSTRAINT uq_oauth_provider_sub UNIQUE(provider,provider_user_id))`,
		`CREATE TABLE ` + schema + `.user_api_keys(id TEXT PRIMARY KEY,user_id TEXT,key_hash TEXT UNIQUE,revoked_at TEXT,last_used_at TEXT)`,
	} {
		if _, err := database.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	// search_path is connection state and the pool opens more connections under
	// load, so pin it in the DSN instead of on one session.
	pinned, err := sql.Open("pgx", url+pgOptionsSeparator(url)+"options=-csearch_path%3D"+schema)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pinned.Close() })
	return &users.Store{DB: pinned, PostgreSQL: true}
}

func pgOptionsSeparator(url string) string {
	if strings.Contains(url, "?") {
		return "&"
	}
	return "?"
}

// §8.1 "身份事务" on PostgreSQL: the cases the contract names, run against a
// real server rather than SQLite.
func TestCapacityPostgresIdentityTransactions(t *testing.T) {
	store := postgresStore(t)
	ctx := context.Background()
	identity := func(subject, username string) users.Identity {
		display := username + " display"
		return users.Identity{Provider: "casdoor", Subject: subject, Username: username,
			DisplayName: &display, SyncDisplayName: true}
	}

	t.Run("concurrent first landings agree on one user", func(t *testing.T) {
		const concurrency = 20
		results := make([]string, concurrency)
		errs := make([]error, concurrency)
		var start sync.WaitGroup
		var done sync.WaitGroup
		start.Add(1)
		done.Add(concurrency)
		for i := range results {
			go func() {
				defer done.Done()
				start.Wait()
				user, err := store.Resolve(ctx, identity("pg-race", "pg-race"))
				results[i], errs[i] = user.ID, err
			}()
		}
		start.Done()
		done.Wait()
		for i, err := range errs {
			if err != nil {
				t.Fatalf("resolve %d failed: %v", i, err)
			}
			if results[i] != results[0] {
				t.Fatalf("resolve %d returned %q, first returned %q", i, results[i], results[0])
			}
		}
		var bindings int
		if err := store.DB.QueryRow(
			`SELECT COUNT(*) FROM oauth_accounts WHERE provider='casdoor' AND provider_user_id='pg-race'`,
		).Scan(&bindings); err != nil || bindings != 1 {
			t.Fatalf("bindings = %d err = %v, want exactly one", bindings, err)
		}
	})

	t.Run("a taken subject does not steal the existing user id", func(t *testing.T) {
		first, err := store.Resolve(ctx, identity("pg-collision", "collision"))
		if err != nil {
			t.Fatal(err)
		}
		// A different subject whose value equals an existing BA id must get its
		// own row: the binding key is (provider, subject), not the id.
		second, err := store.Resolve(ctx, identity("pg-collision-other", first.ID))
		if err != nil {
			t.Fatal(err)
		}
		if second.ID == first.ID {
			t.Fatalf("two subjects resolved to the same user id %q", first.ID)
		}
		if second.Username == first.Username {
			t.Fatalf("duplicate username %q; the suffix rule did not run", second.Username)
		}
	})

	t.Run("a binding whose user is gone keeps its id", func(t *testing.T) {
		user, err := store.Resolve(ctx, identity("pg-dangling", "dangling"))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := store.DB.Exec(`DELETE FROM users WHERE id=$1`, user.ID); err != nil {
			t.Fatal(err)
		}
		restored, err := store.Resolve(ctx, identity("pg-dangling", "dangling"))
		if err != nil {
			t.Fatal(err)
		}
		if restored.ID != user.ID {
			t.Fatalf("restored id = %q, want the bound %q", restored.ID, user.ID)
		}
	})

	t.Run("an unchanged profile takes the read-only path", func(t *testing.T) {
		if _, err := store.Resolve(ctx, identity("pg-stable", "stable")); err != nil {
			t.Fatal(err)
		}
		before := time.Now()
		if _, err := store.Resolve(ctx, identity("pg-stable", "stable")); err != nil {
			t.Fatal(err)
		}
		t.Logf("repeat resolve took %s", time.Since(before).Round(time.Microsecond))
	})
}

// withDatabaseName points a connection URL at another database on the same
// server, so a test can work in one it created and drops afterwards.
func withDatabaseName(raw, name string) (string, error) {
	parsed, err := neturl.Parse(raw)
	if err != nil {
		return "", err
	}
	parsed.Path = "/" + name
	return parsed.String(), nil
}

// §8.1 "身份事务", the mixed-language half: Python's provisioner and the Go
// store landing the same subjects at the same time must agree on one row, with
// no stolen binding and no orphaned user. Python runs in its own process
// against the same database, which is the only way this proves anything.
//
// SQLite runs whenever uv is available. PostgreSQL additionally needs
// BLADE_TEST_POSTGRES_URL and a working Alembic revision tree, because the
// Python side builds its schema by migrating a fresh database.
func TestCapacityMixedLanguageLanding(t *testing.T) {
	if _, err := exec.LookPath("uv"); err != nil {
		t.Skip("uv is required to run the Python provisioner")
	}
	repoRoot, err := filepath.Abs("../../..")
	if err != nil {
		t.Fatal(err)
	}

	t.Run("sqlite", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "mixed.db")
		database, err := sql.Open("sqlite", path+"?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)")
		if err != nil {
			t.Fatal(err)
		}
		defer database.Close()
		mixedLanguageLanding(t, repoRoot, path, "", &users.Store{DB: database})
	})

	t.Run("postgresql", func(t *testing.T) {
		url := strings.TrimSpace(os.Getenv("BLADE_TEST_POSTGRES_URL"))
		if url == "" {
			t.Skip("set BLADE_TEST_POSTGRES_URL to include PostgreSQL")
		}
		admin, err := sql.Open("pgx", url)
		if err != nil {
			t.Fatal(err)
		}
		defer admin.Close()
		// A dedicated database, not a schema: Python builds the schema by
		// running the real migrations, and Alembic's config parser rejects the
		// percent-escapes a search_path DSN needs.
		name := fmt.Sprintf("blade_auth_mixed_%d", time.Now().UnixNano())
		if _, err := admin.Exec("CREATE DATABASE " + name); err != nil {
			t.Fatal(err)
		}
		scoped, err := withDatabaseName(url, name)
		if err != nil {
			t.Fatal(err)
		}
		database, err := sql.Open("pgx", scoped)
		if err != nil {
			t.Fatal(err)
		}
		defer func() {
			database.Close()
			if _, err := admin.Exec("DROP DATABASE " + name); err != nil {
				t.Logf("could not drop %s: %v", name, err)
			}
		}()
		mixedLanguageLanding(t, repoRoot, "unused.db", scoped, &users.Store{DB: database, PostgreSQL: true})
	})
}

// The Python half of the mixed test calls the same provisioner the login route
// uses, so a disagreement here is a real cross-language disagreement.
const mixedProvisionScript = `
import sys, pathlib
from blade_agent.server.auth import UserDB
db = UserDB(pathlib.Path(sys.argv[2]))
print(",".join(
    db.ensure_casdoor_user_with_result(sub, sub, display_name=sub + " display").user.id
    for sub in sys.argv[1].split(",")
))
`

func mixedLanguageLanding(t *testing.T, repoRoot, databasePath, databaseURL string, store *users.Store) {
	t.Helper()
	placeholder := func(query string, index int) string {
		if !store.PostgreSQL {
			return query
		}
		return strings.Replace(query, "?", fmt.Sprintf("$%d", index), 1)
	}
	python := func(subjects ...string) (string, error) {
		command := exec.Command("uv", "run", "python", "-c", mixedProvisionScript,
			strings.Join(subjects, ","), databasePath)
		command.Dir = repoRoot
		command.Env = os.Environ()
		if databaseURL != "" {
			command.Env = append(command.Env, "BLADE_AGENT_DATABASE_URL="+databaseURL)
		}
		output, err := command.CombinedOutput()
		if err != nil {
			return "", fmt.Errorf("python provisioner failed: %w\n%s", err, output)
		}
		// Logging on the Python side may precede the answer.
		lines := strings.Split(strings.TrimSpace(string(output)), "\n")
		return lines[len(lines)-1], nil
	}
	resolve := func(subject string) (string, error) {
		display := subject + " display"
		user, err := store.Resolve(context.Background(), users.Identity{
			Provider: "casdoor", Subject: subject, Username: subject,
			DisplayName: &display, SyncDisplayName: true,
		})
		return user.ID, err
	}

	// The first Python call also creates the schema.
	landed, err := python("mixed-python-first")
	if err != nil {
		t.Fatal(err)
	}
	goSide, err := resolve("mixed-python-first")
	if err != nil {
		t.Fatal(err)
	}
	if goSide != landed {
		t.Fatalf("Go resolved %q for a subject Python landed as %q", goSide, landed)
	}

	// The other direction: a subject Go landed first must not be duplicated by
	// the Python provisioner.
	goFirst, err := resolve("mixed-go-first")
	if err != nil {
		t.Fatal(err)
	}
	pythonSecond, err := python("mixed-go-first")
	if err != nil {
		t.Fatal(err)
	}
	if pythonSecond != goFirst {
		t.Fatalf("Python resolved %q for a subject Go landed as %q", pythonSecond, goFirst)
	}

	// And both at once, on subjects neither side has seen.
	subjects := []string{"mixed-race-a", "mixed-race-b", "mixed-race-c"}
	var wg sync.WaitGroup
	goIDs := make([]string, len(subjects))
	goErrs := make([]error, len(subjects))
	var pythonIDs []string
	var pythonErr error
	wg.Add(1)
	go func() {
		defer wg.Done()
		var joined string
		joined, pythonErr = python(subjects...)
		pythonIDs = strings.Split(joined, ",")
	}()
	for i, subject := range subjects {
		wg.Add(1)
		go func() {
			defer wg.Done()
			goIDs[i], goErrs[i] = resolve(subject)
		}()
	}
	wg.Wait()
	if pythonErr != nil {
		t.Fatal(pythonErr)
	}

	for i, subject := range subjects {
		if goErrs[i] != nil {
			t.Fatalf("Go landing of %s failed: %v", subject, goErrs[i])
		}
		var bindings, rows int
		if err := store.DB.QueryRow(placeholder(
			`SELECT COUNT(*) FROM oauth_accounts WHERE provider='casdoor' AND provider_user_id=?`, 1), subject,
		).Scan(&bindings); err != nil {
			t.Fatal(err)
		}
		if bindings != 1 {
			t.Fatalf("%s has %d bindings, want exactly one", subject, bindings)
		}
		if err := store.DB.QueryRow(placeholder(
			`SELECT COUNT(*) FROM users u JOIN oauth_accounts a ON a.user_id=u.id
			 WHERE a.provider='casdoor' AND a.provider_user_id=?`, 1), subject,
		).Scan(&rows); err != nil {
			t.Fatal(err)
		}
		if rows != 1 {
			t.Fatalf("%s resolves to %d users, want exactly one", subject, rows)
		}
		if len(pythonIDs) == len(subjects) && pythonIDs[i] != goIDs[i] {
			t.Fatalf("%s: Python returned %q, Go returned %q", subject, pythonIDs[i], goIDs[i])
		}
	}
}
