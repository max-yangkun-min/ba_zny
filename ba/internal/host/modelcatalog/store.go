// Package modelcatalog caches the `/api/config/models` response so browser
// requests do not reach Python on every page load.
//
// Go owns no model semantics here: it stores the response Python produced and
// serves it for one refresh window. Everything that decides what the catalogue
// contains - provider probing, override rules, label disambiguation, reasoning
// levels, per-user trimming - stays in Python, which keeps the response
// identical to the pre-migration behaviour by construction.
//
// See docs/specs/261109-go-model-catalog/design.md.
package modelcatalog

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"
)

// RefreshWindow matches Python's ModelCatalogService default. Both layers use
// the same value so an entry never outlives the probe it wraps.
const RefreshWindow = 30 * time.Second

const cacheTable = `CREATE TABLE IF NOT EXISTS model_catalog_cache (
	cache_key  TEXT PRIMARY KEY,
	payload    TEXT NOT NULL,
	fetched_at BIGINT NOT NULL
)`

// Store holds one cached response per cache key. It is Go-owned: the table name
// is listed in host/db.py's _GO_TABLES so Alembic never manages it.
type Store struct {
	DB         *sql.DB
	PostgreSQL bool
	now        func() time.Time
}

// NewStore creates the cache table, which is the only schema Go touches here.
func NewStore(ctx context.Context, database *sql.DB, postgres bool) (*Store, error) {
	store := &Store{DB: database, PostgreSQL: postgres, now: time.Now}
	if _, err := database.ExecContext(ctx, cacheTable); err != nil {
		return nil, fmt.Errorf("create model_catalog_cache: %w", err)
	}
	return store, nil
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

func (s *Store) clock() time.Time {
	if s.now != nil {
		return s.now()
	}
	return time.Now()
}

// Entry is one cached response.
type Entry struct {
	Payload   string
	FetchedAt time.Time
}

// Load returns the cached response. A missing row is (nil, nil) so callers can
// tell "never cached" from a read failure.
func (s *Store) Load(ctx context.Context, key string) (*Entry, error) {
	row := s.DB.QueryRowContext(ctx, s.query(
		`SELECT payload, fetched_at FROM model_catalog_cache WHERE cache_key=?`,
	), key)
	var payload string
	var fetchedAt int64
	if err := row.Scan(&payload, &fetchedAt); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, nil
		}
		return nil, err
	}
	return &Entry{Payload: payload, FetchedAt: time.Unix(fetchedAt, 0)}, nil
}

// Save replaces the cached response for one key.
func (s *Store) Save(ctx context.Context, key, payload string) error {
	_, err := s.DB.ExecContext(ctx, s.query(
		`INSERT INTO model_catalog_cache(cache_key, payload, fetched_at)
		 VALUES(?,?,?)
		 ON CONFLICT(cache_key) DO UPDATE SET payload=excluded.payload, fetched_at=excluded.fetched_at`,
	), key, payload, s.clock().Unix())
	return err
}

// Fresh reports whether the entry may be served without asking Python.
func (s *Store) Fresh(entry *Entry) bool {
	if entry == nil {
		return false
	}
	return s.clock().Sub(entry.FetchedAt) < RefreshWindow
}

// Delete removes one key, used when the cache must not survive a failure.
func (s *Store) Delete(ctx context.Context, key string) error {
	_, err := s.DB.ExecContext(ctx, s.query(
		`DELETE FROM model_catalog_cache WHERE cache_key=?`), key)
	return err
}
