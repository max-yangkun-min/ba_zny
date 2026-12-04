package users

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"maps"
	mrand "math/rand/v2"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/jackc/pgx/v5/pgconn"
	"modernc.org/sqlite"
)

var ErrBusy = errors.New("user database is busy")

type Identity struct {
	Provider, Subject, Username     string
	AvatarURL, UnionID, DisplayName *string
	SyncDisplayName                 bool
}
type User struct {
	ID, Username, CreatedAt string
	AvatarURL, DisplayName  *string
	OrgID                   string
}
type Store struct {
	DB         *sql.DB
	PostgreSQL bool

	writerOnce sync.Once
	writer     chan struct{}

	lastUsedMu    sync.Mutex
	lastUsed      map[apiKeyVersion]time.Time
	lastUsedSweep time.Time

	// identityCache absorbs the per-request identity lookup. Every
	// authenticated call walks Resolve, so without this the whole page load
	// rate lands on one table: at 512 users the fixed 500ms budget below is
	// consumed by queueing and returns ErrBusy, which surfaces as 503 "user
	// database is busy" while neither Postgres nor the CPU is saturated.
	// Page loads only read, so a short TTL is enough; a profile write from this
	// process calls invalidateIdentity and the owner sees the change at once.
	// Entries are fingerprinted by Identity so a changed claim re-resolves.
	identityOnce sync.Once
	identity     *identityCache
}

// serializeWriter queues the writers inside this process instead of letting
// them collide on SQLite's single write lock.
//
// Without it, twenty first-time identities arriving together all run
// BEGIN IMMEDIATE, nineteen get SQLITE_BUSY at once, and each spends one of its
// eight attempts per collision. The attempts run out after roughly 130ms of
// backoff while the 500ms budget is still open, so the request fails with "user
// database is busy" on a host whose commits are merely slow rather than stuck —
// which is exactly what CI reproduced and a fast development disk hides.
// Jittered backoff spreads the herd but cannot create write concurrency SQLite
// does not have.
//
// Queueing costs nothing SQLite was not going to serialize anyway, and it is
// what the Python writers already do with their process-wide lock. The retry
// loop stays for the contention this cannot see: another process writing the
// same file.
//
// PostgreSQL handles concurrent writers itself and is never queued here.
func (s *Store) serializeWriter(ctx context.Context) (func(), error) {
	if s.PostgreSQL {
		return func() {}, nil
	}
	s.writerOnce.Do(func() { s.writer = make(chan struct{}, 1) })
	select {
	case s.writer <- struct{}{}:
		return func() { <-s.writer }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

type queryer interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
	QueryRowContext(context.Context, string, ...any) *sql.Row
}
type binding struct {
	id                      int64
	userID                  string
	username, avatar, union sql.NullString
}

func ptr(v sql.NullString) *string {
	if !v.Valid {
		return nil
	}
	return &v.String
}
func same(a, b *string) bool { return a == nil && b == nil || a != nil && b != nil && *a == *b }

func trimProfileSpace(s string) string {
	return strings.TrimFunc(s, func(r rune) bool { return unicode.IsSpace(r) || r >= 0x1c && r <= 0x1f })
}
func normalized(s *string) *string {
	if s == nil {
		return nil
	}
	v := trimProfileSpace(*s)
	if v == "" {
		return nil
	}
	return &v
}
func random(n int) (string, error) {
	b := make([]byte, n)
	_, err := rand.Read(b)
	return hex.EncodeToString(b), err
}

func (s *Store) query(q string) string {
	if !s.PostgreSQL {
		return q
	}
	n := 0
	var out strings.Builder
	for _, r := range q {
		if r == '?' {
			n++
			fmt.Fprintf(&out, "$%d", n)
		} else {
			out.WriteRune(r)
		}
	}
	return out.String()
}
func (s *Store) load(ctx context.Context, q queryer, in Identity) (*binding, *User, error) {
	b := &binding{}
	err := q.QueryRowContext(ctx, s.query(`SELECT id,user_id,provider_username,avatar_url,union_id FROM oauth_accounts WHERE provider=? AND provider_user_id=?`), in.Provider, in.Subject).Scan(&b.id, &b.userID, &b.username, &b.avatar, &b.union)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil, nil
	}
	if err != nil {
		return nil, nil, err
	}
	u, err := s.user(ctx, q, b.userID)
	return b, u, err
}
func (s *Store) user(ctx context.Context, q queryer, id string) (*User, error) {
	u := &User{}
	var avatar, display, org sql.NullString
	err := q.QueryRowContext(ctx, s.query(`SELECT id,username,avatar_url,display_name,created_at,org_id FROM users WHERE id=?`), id).Scan(&u.ID, &u.Username, &avatar, &display, &u.CreatedAt, &org)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	u.AvatarURL = ptr(avatar)
	u.DisplayName = ptr(display)
	u.OrgID = org.String
	return u, nil
}
func unchanged(b *binding, u *User, in Identity) bool {
	desired := trimProfileSpace(in.Username)
	return u != nil && (desired == "" || u.Username == desired || strings.HasPrefix(u.Username, desired+"_")) && (in.AvatarURL == nil || same(u.AvatarURL, in.AvatarURL)) && b.username.Valid && b.username.String == in.Username && same(ptr(b.avatar), in.AvatarURL) && same(ptr(b.union), in.UnionID) && (!in.SyncDisplayName || same(u.DisplayName, normalized(in.DisplayName)))
}

// Resolve bounds the complete database phase to 500ms and the caller's deadline.
// Unchanged users are served from the identity cache; misses use reads only and
// every write rechecks inside one transaction.
const (
	// resolveBudget bounds the whole database phase of one landing.
	resolveBudget = 500 * time.Millisecond
	// identityTTL caps how stale a cached landing may be. It only has to cover
	// the gap until some other process rewrites the row (an admin rename, an
	// OAuth profile change), since writes inside this process invalidate.
	identityTTL = 30 * time.Second
	// identityCacheMax bounds memory: entries are a few hundred bytes each, so
	// this stays in the low megabytes while holding every concurrent user.
	identityCacheMax = 16384
)

type resolveOption func(*resolveOptions)

type resolveOptions struct{ bypassCache bool }

// WithoutIdentityCache forces a database landing. Profile writers use it so the
// row they are about to rewrite is the one they read.
func WithoutIdentityCache() resolveOption {
	return func(o *resolveOptions) { o.bypassCache = true }
}

func (s *Store) Resolve(ctx context.Context, in Identity, opts ...resolveOption) (User, error) {
	if in.Provider == "" || in.Subject == "" {
		return User{}, errors.New("identity provider and subject are required")
	}
	var options resolveOptions
	for _, opt := range opts {
		opt(&options)
	}
	if !options.bypassCache {
		if user, ok := s.cachedIdentity(in); ok {
			return user, nil
		}
	}
	return s.resolveUncached(ctx, in)
}

// resolveUncached is Resolve without the identity cache, for callers that must
// observe the database (profile writes) and for the cache's own misses.
func (s *Store) resolveUncached(ctx context.Context, in Identity) (User, error) {
	ctx, cancel := context.WithTimeout(ctx, resolveBudget)
	defer cancel()
	for attempt := 0; attempt < 8; attempt++ {
		b, u, err := s.load(ctx, s.DB, in)
		if err == nil && unchanged(b, u, in) {
			s.rememberIdentity(in, *u)
			return *u, nil
		}
		if err == nil {
			u, err = s.write(ctx, in)
			if err == nil {
				s.rememberIdentity(in, *u)
				return *u, nil
			}
		}
		if ctx.Err() != nil {
			if errors.Is(ctx.Err(), context.Canceled) {
				return User{}, ctx.Err()
			}
			return User{}, ErrBusy
		}
		if !retryable(err) {
			return User{}, err
		}
		if attempt == 7 {
			return User{}, ErrBusy
		}
		window := min(5*time.Millisecond*time.Duration(1<<attempt), 64*time.Millisecond)
		delay := window/2 + time.Duration(mrand.Int64N(int64(window/2)+1))
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			if errors.Is(ctx.Err(), context.Canceled) {
				return User{}, ctx.Err()
			}
			return User{}, ErrBusy
		case <-timer.C:
		}
	}
	return User{}, ErrBusy
}
func (s *Store) write(ctx context.Context, in Identity) (*User, error) {
	release, err := s.serializeWriter(ctx)
	if err != nil {
		return nil, err
	}
	defer release()
	conn, err := s.DB.Conn(ctx)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	var q queryer = conn
	var tx *sql.Tx
	if s.PostgreSQL {
		tx, err = conn.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
		if err != nil {
			return nil, err
		}
		defer tx.Rollback()
		q = tx
	} else {
		var timeout int
		if err = conn.QueryRowContext(ctx, "PRAGMA busy_timeout").Scan(&timeout); err != nil {
			return nil, err
		}
		if _, err = conn.ExecContext(ctx, "PRAGMA busy_timeout=0"); err != nil {
			return nil, err
		}
		defer conn.ExecContext(context.Background(), fmt.Sprintf("PRAGMA busy_timeout=%d", timeout))
		if _, err = conn.ExecContext(ctx, "BEGIN IMMEDIATE"); err != nil {
			return nil, err
		}
		defer conn.ExecContext(context.Background(), "ROLLBACK")
	}
	u, err := s.apply(ctx, q, in)
	if err != nil {
		return nil, err
	}
	if err = ctx.Err(); err != nil {
		return nil, err
	}
	if tx != nil {
		err = tx.Commit()
	} else {
		_, err = conn.ExecContext(ctx, "COMMIT")
	}
	return u, err
}
func (s *Store) uniqueName(ctx context.Context, q queryer, base, exclude string) (string, error) {
	base = trimProfileSpace(base)
	if base == "" {
		base = "user"
	}
	candidate := base
	for {
		var found int
		err := q.QueryRowContext(ctx, s.query(`SELECT 1 FROM users WHERE username=? AND id<>?`), candidate, exclude).Scan(&found)
		if errors.Is(err, sql.ErrNoRows) {
			return candidate, nil
		}
		if err != nil {
			return "", err
		}
		suffix, err := random(2)
		if err != nil {
			return "", err
		}
		candidate = base + "_" + suffix
	}
}
func (s *Store) userIDInUse(ctx context.Context, q queryer, id string) (bool, error) {
	var used bool
	err := q.QueryRowContext(ctx, s.query(`SELECT EXISTS(SELECT 1 FROM users WHERE id=?) OR EXISTS(SELECT 1 FROM oauth_accounts WHERE user_id=?)`), id, id).Scan(&used)
	return used, err
}
func (s *Store) apply(ctx context.Context, q queryer, in Identity) (*User, error) {
	b, u, err := s.load(ctx, q, in)
	if err != nil {
		return nil, err
	}
	if u == nil {
		id := ""
		if b != nil {
			id = b.userID
		} else if in.Provider == "casdoor" {
			used, e := s.userIDInUse(ctx, q, in.Subject)
			if e != nil {
				return nil, e
			}
			if !used {
				id = in.Subject
			}
		}
		if id == "" {
			for {
				id, err = random(6)
				if err != nil {
					return nil, err
				}
				used, e := s.userIDInUse(ctx, q, id)
				if e != nil {
					return nil, e
				}
				if !used {
					break
				}
			}
		}
		name, e := s.uniqueName(ctx, q, in.Username, "")
		if e != nil {
			return nil, e
		}
		now := time.Now().UTC().Format("2006-01-02T15:04:05.000000+00:00")
		_, err = q.ExecContext(ctx, s.query(`INSERT INTO users(id,username,password_hash,avatar_url,created_at) VALUES(?,?,'',?,?)`), id, name, in.AvatarURL, now)
		if err != nil {
			return nil, err
		}
		u = &User{ID: id, Username: name, AvatarURL: in.AvatarURL, CreatedAt: now}
	}
	if b == nil {
		_, err = q.ExecContext(ctx, s.query(`INSERT INTO oauth_accounts(user_id,provider,provider_user_id,union_id,provider_username,avatar_url,created_at) VALUES(?,?,?,?,?,?,?)`), u.ID, in.Provider, in.Subject, in.UnionID, in.Username, in.AvatarURL, time.Now().UTC().Format("2006-01-02T15:04:05.000000+00:00"))
	} else {
		fields := []string{}
		args := []any{}
		for _, f := range []struct {
			name     string
			old, new *string
		}{{"union_id", ptr(b.union), in.UnionID}, {"provider_username", ptr(b.username), &in.Username}, {"avatar_url", ptr(b.avatar), in.AvatarURL}} {
			if !same(f.old, f.new) {
				fields = append(fields, f.name+"=?")
				args = append(args, f.new)
			}
		}
		if len(fields) > 0 {
			args = append(args, b.id)
			_, err = q.ExecContext(ctx, s.query("UPDATE oauth_accounts SET "+strings.Join(fields, ",")+" WHERE id=?"), args...)
		}
	}
	if err != nil {
		return nil, err
	}
	fields := []string{}
	args := []any{}
	desired := trimProfileSpace(in.Username)
	if desired != "" && u.Username != desired && !strings.HasPrefix(u.Username, desired+"_") {
		u.Username, err = s.uniqueName(ctx, q, desired, u.ID)
		if err != nil {
			return nil, err
		}
		fields = append(fields, "username=?")
		args = append(args, u.Username)
	}
	if in.AvatarURL != nil && !same(u.AvatarURL, in.AvatarURL) {
		u.AvatarURL = in.AvatarURL
		fields = append(fields, "avatar_url=?")
		args = append(args, in.AvatarURL)
	}
	if in.SyncDisplayName && !same(u.DisplayName, normalized(in.DisplayName)) {
		u.DisplayName = normalized(in.DisplayName)
		fields = append(fields, "display_name=?")
		args = append(args, u.DisplayName)
	}
	if len(fields) > 0 {
		args = append(args, u.ID)
		_, err = q.ExecContext(ctx, s.query("UPDATE users SET "+strings.Join(fields, ",")+" WHERE id=?"), args...)
	}
	return u, err
}
func retryable(err error) bool {
	var pg *pgconn.PgError
	if errors.As(err, &pg) {
		switch pg.Code {
		case "40001", "40P01":
			return true
		case "23505":
			return pg.ConstraintName == "users_pkey" || pg.ConstraintName == "users_username_key" || pg.ConstraintName == "uq_oauth_provider_sub"
		}
		return false
	}
	var sq *sqlite.Error
	return errors.As(err, &sq) && (sq.Code()&255 == 5 || sq.Code() == 1555 || sq.Code() == 2067)
}

type PATStatus struct {
	ID, UserID, CreatedAt string
	Revoked               bool
}

// CheckPAT only checks local status. nil means no local record, which does not
// invalidate a centrally verified PAT. This function never authenticates.
func (s *Store) CheckPAT(ctx context.Context, token string) (*PATStatus, error) {
	if !strings.HasPrefix(token, "sk-blade-v3-") {
		return nil, errors.New("only v3 PAT local status is supported")
	}
	hash := sha256.Sum256([]byte(token))
	var revokedAt sql.NullString
	record := &PATStatus{}
	err := s.DB.QueryRowContext(ctx, s.query(`SELECT id,user_id,created_at,revoked_at FROM user_api_keys WHERE key_hash=?`), hex.EncodeToString(hash[:])).Scan(&record.ID, &record.UserID, &record.CreatedAt, &revokedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	record.Revoked = revokedAt.Valid
	return record, nil
}

const lastUsedWindow = 5 * time.Minute

// Managed PAT rotation can reuse the row ID while resetting its usage time.
type apiKeyVersion struct{ id, createdAt string }

// RecordLastUsed records a sampled use without issuing SQL for every reconnect.
func (s *Store) RecordLastUsed(ctx context.Context, key *PATStatus, when time.Time) error {
	version := apiKeyVersion{key.ID, key.CreatedAt}
	s.lastUsedMu.Lock()
	if until, ok := s.lastUsed[version]; ok && when.Before(until) {
		s.lastUsedMu.Unlock()
		return nil
	}
	if !when.Before(s.lastUsedSweep) {
		maps.DeleteFunc(s.lastUsed, func(_ apiKeyVersion, until time.Time) bool { return !when.Before(until) })
		s.lastUsedSweep = when.Add(lastUsedWindow)
	}
	if s.lastUsed == nil {
		s.lastUsed = make(map[apiKeyVersion]time.Time)
	}
	until := when.Add(lastUsedWindow)
	s.lastUsed[version] = until
	s.lastUsedMu.Unlock()

	err := s.TouchLastUsed(ctx, map[string]time.Time{key.ID: when})
	if err != nil {
		s.lastUsedMu.Lock()
		if s.lastUsed[version] == until {
			delete(s.lastUsed, version)
		}
		s.lastUsedMu.Unlock()
	}
	return err
}

func (s *Store) TouchLastUsed(ctx context.Context, updates map[string]time.Time) error {
	if len(updates) == 0 {
		return nil
	}
	// Match Python's ID order. On Postgres, group into one async-commit
	// transaction so last_used_at sampling never blocks on WAL fsync.
	// Older Python writers omitted the fractional part at whole UTC seconds.
	const timestampFormat = "2006-01-02T15:04:05.000000+00:00"
	const stmt = `
			UPDATE user_api_keys SET last_used_at=? WHERE id=? AND (
				last_used_at IS NULL OR CASE WHEN length(last_used_at) = 25
					THEN replace(last_used_at, '+00:00', '.000000+00:00')
					ELSE last_used_at END < ?
			)`
	if s.PostgreSQL {
		tx, err := s.DB.BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		if _, err := tx.ExecContext(ctx, "SET LOCAL synchronous_commit = off"); err != nil {
			return err
		}
		q := s.query(stmt)
		for _, id := range slices.Sorted(maps.Keys(updates)) {
			when := updates[id].UTC()
			stamp := when.Format(timestampFormat)
			cutoff := when.Add(-lastUsedWindow).Format(timestampFormat)
			if _, err := tx.ExecContext(ctx, q, stamp, id, cutoff); err != nil {
				return err
			}
		}
		return tx.Commit()
	}
	for _, id := range slices.Sorted(maps.Keys(updates)) {
		when := updates[id].UTC()
		stamp := when.Format(timestampFormat)
		cutoff := when.Add(-lastUsedWindow).Format(timestampFormat)
		_, err := s.DB.ExecContext(ctx, s.query(stmt), stamp, id, cutoff)
		if err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) FirstActiveV3Plaintext(ctx context.Context, userID string) (string, error) {
	const prefix = "sk-blade-v3-"
	var plaintext string
	err := s.DB.QueryRowContext(ctx, s.query(`
		SELECT plaintext FROM user_api_keys
		WHERE user_id = ? AND revoked_at IS NULL AND plaintext IS NOT NULL AND key_prefix = 'sk-blade-v3-'
		ORDER BY CASE WHEN managed IS TRUE THEN 0 ELSE 1 END, created_at DESC LIMIT 1
	`), userID).Scan(&plaintext)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if !strings.HasPrefix(plaintext, prefix) {
		return "", nil
	}
	return plaintext, nil
}
