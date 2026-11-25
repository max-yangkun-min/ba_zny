package users

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"time"

	badb "github.com/blade-hq/blade-agent/ba/internal/db"
	_ "github.com/jackc/pgx/v5/stdlib"
)

func sqliteStore(t *testing.T) *Store {
	t.Helper()
	dsn, err := badb.SQLiteDSN(filepath.Join(t.TempDir(), "users.db"))
	if err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	for _, stmt := range []string{
		`CREATE TABLE users(id TEXT PRIMARY KEY,username TEXT NOT NULL UNIQUE,password_hash TEXT NOT NULL DEFAULT '',avatar_url TEXT,display_name TEXT,org_id TEXT,created_at TEXT NOT NULL)`,
		`CREATE TABLE oauth_accounts(id INTEGER PRIMARY KEY,user_id TEXT NOT NULL,provider TEXT NOT NULL,provider_user_id TEXT NOT NULL,union_id TEXT,provider_username TEXT,avatar_url TEXT,created_at TEXT NOT NULL,UNIQUE(provider,provider_user_id))`,
		`CREATE TABLE user_api_keys(id TEXT PRIMARY KEY,user_id TEXT,key_hash TEXT UNIQUE,revoked_at TEXT,last_used_at TEXT,created_at TEXT NOT NULL DEFAULT '2026-01-01')`,
	} {
		if _, err = db.Exec(stmt); err != nil {
			t.Fatal(err)
		}
	}
	return &Store{DB: db}
}
func textPtr(v string) *string { return &v }
func TestStableBindingProfilesAndReadOnlyFastPath(t *testing.T) {
	s := sqliteStore(t)
	ctx := context.Background()
	if _, err := s.DB.Exec(`INSERT INTO users(id,username,created_at) VALUES('subject','alice','2026-01-01')`); err != nil {
		t.Fatal(err)
	}
	in := Identity{Provider: "casdoor", Subject: "subject", Username: "alice", AvatarURL: textPtr("avatar"), DisplayName: textPtr(" Alice "), SyncDisplayName: true}
	u, err := s.Resolve(ctx, in)
	if err != nil {
		t.Fatal(err)
	}
	if u.ID == "subject" || u.Username == "alice" || *u.DisplayName != "Alice" {
		t.Fatalf("unexpected user: %+v", u)
	}
	lock, err := s.DB.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	if _, err = lock.ExecContext(ctx, "BEGIN IMMEDIATE"); err != nil {
		t.Fatal(err)
	}
	got, err := s.Resolve(ctx, in)
	if err != nil || got.ID != u.ID {
		t.Fatalf("unchanged path tried writing: %+v %v", got, err)
	}
	lock.ExecContext(ctx, "ROLLBACK")
	in.AvatarURL = nil
	in.DisplayName = nil
	got, err = s.Resolve(ctx, in)
	if err != nil {
		t.Fatal(err)
	}
	if got.ID != u.ID || got.Username != u.Username || got.AvatarURL == nil || got.DisplayName != nil {
		t.Fatalf("profile semantics: %+v", got)
	}
}
func TestBindingFailureRollsBackNewUser(t *testing.T) {
	s := sqliteStore(t)
	_, err := s.DB.Exec(`CREATE TRIGGER reject_binding BEFORE INSERT ON oauth_accounts BEGIN SELECT RAISE(ABORT,'injected'); END`)
	if err != nil {
		t.Fatal(err)
	}
	_, err = s.Resolve(context.Background(), Identity{Provider: "casdoor", Subject: "rollback", Username: "rollback"})
	if err == nil || errors.Is(err, ErrBusy) {
		t.Fatalf("non-competitive failure must surface: %v", err)
	}
	var count int
	s.DB.QueryRow(`SELECT count(*) FROM users`).Scan(&count)
	if count != 0 {
		t.Fatal("orphan user committed")
	}
}
func TestWriterBudgetAndCancellation(t *testing.T) {
	s := sqliteStore(t)
	ctx := context.Background()
	conn, err := s.DB.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if _, err = conn.ExecContext(ctx, "BEGIN IMMEDIATE"); err != nil {
		t.Fatal(err)
	}
	defer conn.ExecContext(ctx, "ROLLBACK")
	limited, cancel := context.WithTimeout(ctx, 15*time.Millisecond)
	defer cancel()
	started := time.Now()
	_, err = s.Resolve(limited, Identity{Provider: "casdoor", Subject: "busy", Username: "busy"})
	if !errors.Is(err, ErrBusy) || time.Since(started) > time.Second {
		t.Fatalf("unbounded writer: %v %s", err, time.Since(started))
	}
	canceled, stop := context.WithCancel(ctx)
	stop()
	_, err = s.Resolve(canceled, Identity{Provider: "casdoor", Subject: "cancel", Username: "cancel"})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("cancellation lost: %v", err)
	}
}

func TestPATLocalStatusAndMonotonicStatistics(t *testing.T) {
	s := sqliteStore(t)
	ctx := context.Background()
	token := "sk-blade-v3-test-local-status"
	record, err := s.CheckPAT(ctx, token)
	if err != nil || record != nil {
		t.Fatalf("unknown centrally valid PAT must remain possible: %v %v", record, err)
	}
	digest := sha256.Sum256([]byte(token))
	if _, err = s.DB.Exec(`INSERT INTO user_api_keys(id,user_id,key_hash) VALUES('key','user',?)`, hex.EncodeToString(digest[:])); err != nil {
		t.Fatal(err)
	}
	record, err = s.CheckPAT(ctx, token)
	if err != nil || record.ID != "key" || record.UserID != "user" || record.Revoked {
		t.Fatalf("unexpected local status: %+v %v", record, err)
	}
	latest := time.Date(2026, 9, 8, 8, 0, 0, 123000, time.UTC)
	if err = s.TouchLastUsed(ctx, map[string]time.Time{"key": latest}); err != nil {
		t.Fatal(err)
	}
	if err = s.TouchLastUsed(ctx, map[string]time.Time{"key": latest.Add(-time.Hour)}); err != nil {
		t.Fatal(err)
	}
	var stamp string
	s.DB.QueryRow(`SELECT last_used_at FROM user_api_keys WHERE id='key'`).Scan(&stamp)
	parsed, err := time.Parse(time.RFC3339Nano, stamp)
	if err != nil || !parsed.Equal(latest) {
		t.Fatalf("timestamp regressed: %s %v", stamp, err)
	}
	s.DB.Exec(`UPDATE user_api_keys SET revoked_at='2026-09-08' WHERE id='key'`)
	record, err = s.CheckPAT(ctx, token)
	if err != nil || !record.Revoked {
		t.Fatalf("revocation hidden: %+v %v", record, err)
	}
	if _, err = s.CheckPAT(ctx, "sk-blade-old"); err == nil {
		t.Fatal("legacy PAT admitted")
	}
}

func TestTouchLastUsedOrdersBatchAndSkipsUnchangedRows(t *testing.T) {
	s := sqliteStore(t)
	ctx := context.Background()
	wholeSecond := time.Date(2026, 11, 25, 0, 0, 0, 0, time.UTC)
	boundary := wholeSecond.Add(lastUsedWindow)
	later := boundary.Add(time.Microsecond)
	for _, stmt := range []string{
		`CREATE TABLE last_used_writes(id TEXT)`,
		`CREATE TRIGGER log_last_used AFTER UPDATE OF last_used_at ON user_api_keys
			BEGIN INSERT INTO last_used_writes VALUES (NEW.id); END`,
		`INSERT INTO user_api_keys(id,last_used_at) VALUES
			('newer','2026-11-25T00:00:00+00:00'), ('equal','2026-11-25T00:00:00+00:00')`,
	} {
		if _, err := s.DB.Exec(stmt); err != nil {
			t.Fatal(err)
		}
	}
	updates := map[string]time.Time{"equal": boundary, "newer": later, "missing": later}
	want := []string{"newer"}
	for i := 9; i >= 0; i-- {
		id := fmt.Sprintf("key-%02d", i)
		if _, err := s.DB.Exec(`INSERT INTO user_api_keys(id) VALUES(?)`, id); err != nil {
			t.Fatal(err)
		}
		updates[id] = later
		want = append(want, id)
	}
	slices.Sort(want)
	if err := s.TouchLastUsed(ctx, updates); err != nil {
		t.Fatal(err)
	}
	if err := s.TouchLastUsed(ctx, map[string]time.Time{"newer": wholeSecond, "key-00": later}); err != nil {
		t.Fatal(err)
	}
	rows, err := s.DB.Query(`SELECT id FROM last_used_writes ORDER BY rowid`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var got []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			t.Fatal(err)
		}
		got = append(got, id)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(got, want) {
		t.Fatalf("written IDs = %v, want %v", got, want)
	}
}

func TestRecordLastUsedThrottlesReconnectsAndReleasesFailedWrites(t *testing.T) {
	s := sqliteStore(t)
	ctx := context.Background()
	if _, err := s.DB.Exec(`INSERT INTO user_api_keys(id) VALUES('key')`); err != nil {
		t.Fatal(err)
	}
	key := &PATStatus{ID: "key", CreatedAt: "original"}
	when := time.Date(2026, 11, 25, 0, 0, 0, 0, time.UTC)
	if err := s.RecordLastUsed(ctx, key, when); err != nil {
		t.Fatal(err)
	}
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	if err := s.RecordLastUsed(canceled, key, when.Add(time.Minute)); err != nil {
		t.Fatalf("reconnect should skip SQL: %v", err)
	}
	next := when.Add(lastUsedWindow + time.Microsecond)
	if err := s.RecordLastUsed(canceled, key, next); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected a write after the window, got %v", err)
	}
	if err := s.RecordLastUsed(ctx, key, next); err != nil {
		t.Fatal(err)
	}
	var stamp string
	if err := s.DB.QueryRow(`SELECT last_used_at FROM user_api_keys WHERE id='key'`).Scan(&stamp); err != nil || stamp != "2026-11-25T00:05:00.000001+00:00" {
		t.Fatalf("failed write did not release the window: %q, %v", stamp, err)
	}
	if _, err := s.DB.Exec(`UPDATE user_api_keys SET last_used_at=NULL WHERE id='key'`); err != nil {
		t.Fatal(err)
	}
	key.CreatedAt = "rotated"
	if err := s.RecordLastUsed(ctx, key, next.Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	if err := s.DB.QueryRow(`SELECT last_used_at FROM user_api_keys WHERE id='key'`).Scan(&stamp); err != nil || stamp != "2026-11-25T00:05:01.000001+00:00" {
		t.Fatalf("rotation should record first use: %q, %v", stamp, err)
	}
}

func TestDanglingBindingReservesUserID(t *testing.T) {
	s := sqliteStore(t)
	ctx := context.Background()
	if _, err := s.DB.Exec(`INSERT INTO oauth_accounts(user_id,provider,provider_user_id,created_at) VALUES('reserved-ba-id','casdoor','original-sub','2026-01-01')`); err != nil {
		t.Fatal(err)
	}
	fresh, err := s.Resolve(ctx, Identity{Provider: "casdoor", Subject: "reserved-ba-id", Username: "new-user"})
	if err != nil {
		t.Fatal(err)
	}
	if fresh.ID == "reserved-ba-id" {
		t.Fatal("new identity claimed a dangling binding's reserved ACL identity")
	}
	original, err := s.Resolve(ctx, Identity{Provider: "casdoor", Subject: "original-sub", Username: "original"})
	if err != nil {
		t.Fatal(err)
	}
	if original.ID != "reserved-ba-id" || original.ID == fresh.ID {
		t.Fatalf("restoration changed ownership: %+v %+v", original, fresh)
	}
}

func TestProfileWhitespaceMatchesPython(t *testing.T) {
	s := sqliteStore(t)
	u, err := s.Resolve(context.Background(), Identity{Provider: "casdoor", Subject: "spaces", Username: "\x1c Alice \x1f", DisplayName: textPtr("\x1d名字\x1e"), SyncDisplayName: true})
	if err != nil {
		t.Fatal(err)
	}
	if u.Username != "Alice" || u.DisplayName == nil || *u.DisplayName != "名字" {
		t.Fatalf("Python strip mismatch: %+v", u)
	}
}

// Twenty first-time identities arriving together is the contract's cold-start
// target (#2467 §8.1). They contend for one SQLite write lock, so without
// jittered backoff the losers wake in step, collide again and exhaust the eight
// attempts — the failure looks like "user database is busy" rather than a
// deadline, and it reached the HTTP acceptance run before this test existed.
func TestConcurrentFirstLandingsStayWithinTheRetryBudget(t *testing.T) {
	s := sqliteStore(t)
	const concurrency = 20
	ids := make([]string, concurrency)
	errs := make([]error, concurrency)
	var start, done sync.WaitGroup
	start.Add(1)
	done.Add(concurrency)
	elapsed := make([]time.Duration, concurrency)
	for i := range ids {
		go func() {
			defer done.Done()
			start.Wait()
			subject := fmt.Sprintf("cold-%02d", i)
			began := time.Now()
			user, err := s.Resolve(context.Background(), Identity{
				Provider: "casdoor", Subject: subject, Username: subject,
				DisplayName: textPtr(subject + " display"), SyncDisplayName: true,
			})
			elapsed[i] = time.Since(began)
			ids[i], errs[i] = user.ID, err
		}()
	}
	start.Done()
	done.Wait()

	seen := map[string]bool{}
	for i, err := range errs {
		if err != nil {
			t.Fatalf("landing %d failed after %s: %v", i, elapsed[i].Round(time.Millisecond), err)
		}
		if seen[ids[i]] {
			t.Fatalf("landing %d reused id %q", i, ids[i])
		}
		seen[ids[i]] = true
	}
	var rows int
	if err := s.DB.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&rows); err != nil || rows != concurrency {
		t.Fatalf("users rows = %d err = %v, want %d", rows, err, concurrency)
	}
}

// Landing has to stay index-backed as the deployment grows. The write
// transaction looks up whether a candidate id is already taken, which scans
// oauth_accounts by user_id; production indexes that column, and losing the
// index turns every landing into a full scan while the single SQLite write lock
// is held. Forty thousand rows make that difference obvious — without the index
// this test spends its whole 500ms budget queueing behind other writers.
func TestConcurrentFirstLandingsStayIndexBackedOnALargeTable(t *testing.T) {
	s := sqliteStore(t)
	if _, err := s.DB.Exec(`CREATE INDEX idx_oauth_accounts_user_id ON oauth_accounts(user_id)`); err != nil {
		t.Fatal(err)
	}
	if _, err := s.DB.Exec(`
		WITH RECURSIVE padding(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM padding WHERE n < 40000)
		INSERT INTO oauth_accounts(user_id,provider,provider_user_id,created_at)
		SELECT 'pad-' || n, 'casdoor', 'pad-sub-' || n, '2026-01-01' FROM padding`); err != nil {
		t.Fatal(err)
	}

	const concurrency = 20
	errs := make([]error, concurrency)
	var start, done sync.WaitGroup
	start.Add(1)
	done.Add(concurrency)
	elapsed := make([]time.Duration, concurrency)
	for i := range errs {
		go func() {
			defer done.Done()
			start.Wait()
			subject := fmt.Sprintf("slow-%02d", i)
			began := time.Now()
			_, errs[i] = s.Resolve(context.Background(), Identity{
				Provider: "casdoor", Subject: subject, Username: subject,
				DisplayName: textPtr(subject + " display"), SyncDisplayName: true,
			})
			elapsed[i] = time.Since(began)
		}()
	}
	start.Done()
	done.Wait()

	for i, err := range errs {
		if err != nil {
			t.Fatalf("landing %d failed after %s: %v", i, elapsed[i].Round(time.Millisecond), err)
		}
	}
}
