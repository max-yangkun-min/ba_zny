package db

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log"
	"net/url"
	"path/filepath"
	"strings"
	"time"

	_ "github.com/jackc/pgx/v5/stdlib"
	_ "modernc.org/sqlite"
)

var errSQLiteSchemaMissing = errors.New("sqlite schema is missing")

// RequiredRevision must equal the head in server/alembic/versions; the test
// TestRequiredRevisionMatchesAlembicHead keeps this value in sync.
const RequiredRevision = "4b7c0d3e6f90"

// One gateway pool shares PG's 60 connections with Python's 2+1 per worker
// (including the daemon) and other services. At 8 HTTP workers, 20+9*3=47
// leaves room for those services and PG's reserved connections; more workers
// or gateway replicas require a larger server budget. The runner has no PG pool.
const postgresMaxConns = 20

type Options struct{ Workspace, DatabaseURL string }

func ResolveURL(workspace, configured string) (driver, dsn string, err error) {
	configured = strings.TrimSpace(configured)
	if configured == "" || strings.HasPrefix(configured, "sqlite") {
		if workspace == "" {
			return "", "", fmt.Errorf("workspace path is empty")
		}
		return "sqlite", filepath.Join(workspace, ".sessions.db"), nil
	}
	if strings.HasPrefix(configured, "postgres://") {
		configured = "postgresql://" + strings.TrimPrefix(configured, "postgres://")
	}
	if strings.HasPrefix(configured, "postgresql+psycopg://") {
		configured = "postgresql://" + strings.TrimPrefix(configured, "postgresql+psycopg://")
	}
	if strings.HasPrefix(configured, "postgresql://") {
		if _, parseErr := url.Parse(configured); parseErr != nil {
			return "", "", fmt.Errorf("invalid PostgreSQL database URL: %s", RedactURL(configured))
		}
		return "pgx", configured, nil
	}
	return "", "", fmt.Errorf("unsupported database URL scheme")
}

// SQLiteDSN returns the connection string this deployment uses for a SQLite
// file, including the pragmas every physical connection needs.
//
// It is exported so tests open their fixtures the same way the server does.
// A fixture that leaves the defaults runs with synchronous=FULL — an fsync per
// commit — which is slower than production rather than equivalent to it, and a
// test that is slower than production fails for reasons production does not
// have. The pragmas mirror the Python side (host/db.py `_sqlite_pragmas_listener`).
//
// database/sql may replace even a single pooled connection, so these travel in
// the driver's initialization params rather than being executed once.
func SQLiteDSN(path string) (string, error) {
	absolute, err := filepath.Abs(path)
	if err != nil {
		return "", fmt.Errorf("resolve SQLite path: %w", err)
	}
	absolute = filepath.ToSlash(absolute)
	if !strings.HasPrefix(absolute, "/") {
		absolute = "/" + absolute
	}
	params := url.Values{"_pragma": {
		"busy_timeout=5000", "journal_mode=WAL", "synchronous=NORMAL", "foreign_keys=ON",
	}}
	return (&url.URL{Scheme: "file", Path: absolute, RawQuery: params.Encode()}).String(), nil
}

func Open(ctx context.Context, opts Options) (*sql.DB, error) {
	driver, dsn, err := ResolveURL(opts.Workspace, opts.DatabaseURL)
	if err != nil {
		return nil, err
	}
	if driver == "sqlite" {
		dsn, err = SQLiteDSN(dsn)
		if err != nil {
			return nil, err
		}
	}
	database, err := sql.Open(driver, dsn)
	if err != nil {
		if driver == "pgx" {
			return nil, fmt.Errorf("open PostgreSQL database failed: %s", RedactURL(dsn))
		}
		return nil, fmt.Errorf("open database: %w", err)
	}
	closeOnError := true
	defer func() {
		if closeOnError {
			_ = database.Close()
		}
	}()
	if driver == "pgx" {
		// Queue bursts within the caller's context instead of opening one PG
		// connection per request and exhausting the server shared with Python.
		database.SetMaxOpenConns(postgresMaxConns)
		// Keep burst capacity warm rather than falling back to sql.DB's two idle
		// connections. Retire unused sockets after 10 minutes, and rotate active
		// ones hourly; pgx also checks stale connections when the pool reuses them.
		database.SetMaxIdleConns(postgresMaxConns)
		database.SetConnMaxIdleTime(10 * time.Minute)
		database.SetConnMaxLifetime(time.Hour)
	}
	if driver == "sqlite" {
		database.SetMaxOpenConns(1)
		var lastLog time.Time
		for {
			if err = database.PingContext(ctx); err == nil {
				break
			}
			if !sqliteRetryable(err) {
				return nil, err
			}
			if time.Since(lastLog) >= 10*time.Second {
				log.Printf("等待 SQLite 配置完成: %v", err)
				lastLog = time.Now()
			}
			if !waitRetry(ctx) {
				return nil, ctx.Err()
			}
		}
		for {
			if err = CheckSQLiteSchema(ctx, database); err == nil {
				break
			}
			if !sqliteRetryable(err) {
				return nil, err
			}
			if time.Since(lastLog) >= 10*time.Second {
				log.Printf("等待 SQLite Alembic 迁移: %v", err)
				lastLog = time.Now()
			}
			if !waitRetry(ctx) {
				return nil, ctx.Err()
			}
		}
	} else {
		var lastLog time.Time
		for {
			if err = database.PingContext(ctx); err == nil {
				err = CheckRevision(ctx, database)
			}
			if err == nil {
				break
			}
			if time.Since(lastLog) >= 10*time.Second {
				log.Printf("等待 PostgreSQL 就绪: %v", err)
				lastLog = time.Now()
			}
			if !waitRetry(ctx) {
				return nil, ctx.Err()
			}
		}
	}
	closeOnError = false
	return database, nil
}

func waitRetry(ctx context.Context) bool {
	select {
	case <-ctx.Done():
		return false
	case <-time.After(500 * time.Millisecond):
		return true
	}
}

func CheckSQLiteSchema(ctx context.Context, database *sql.DB) error {
	var revision string
	err := database.QueryRowContext(ctx, "SELECT version_num FROM alembic_version LIMIT 1").Scan(&revision)
	if errors.Is(err, sql.ErrNoRows) || (err != nil && strings.Contains(strings.ToLower(err.Error()), "no such table: alembic_version")) {
		return fmt.Errorf("SQLite Alembic revision is not ready: %w", errSQLiteSchemaMissing)
	}
	if err != nil {
		return fmt.Errorf("SQLite schema check failed: %w", err)
	}
	if revision != RequiredRevision {
		return fmt.Errorf("SQLite Alembic revision %q does not match required %q: %w", revision, RequiredRevision, errSQLiteSchemaMissing)
	}
	return nil
}

func sqliteRetryable(err error) bool {
	if err == nil || errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return false
	}
	if errors.Is(err, errSQLiteSchemaMissing) {
		return true
	}
	message := strings.ToLower(err.Error())
	return strings.Contains(message, "database is locked") || strings.Contains(message, "database is busy") || strings.Contains(message, "sqlite_busy") || strings.Contains(message, "sqlite_locked")
}

func CheckRevision(ctx context.Context, database *sql.DB) error {
	var revision string
	if err := database.QueryRowContext(ctx, `SELECT version_num FROM alembic_version LIMIT 1`).Scan(&revision); err != nil {
		return fmt.Errorf("database schema check failed: Alembic revision is unavailable; run migrations with Python/Alembic (Go never runs migrations): %w", err)
	}
	if revision != RequiredRevision {
		return fmt.Errorf("database schema revision %q does not match required %q; run migrations with Python/Alembic", revision, RequiredRevision)
	}
	return nil
}

// RedactURL is safe for startup errors and logs.
func RedactURL(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return "<invalid database URL>"
	}
	if u.User != nil {
		u.User = url.User(u.User.Username())
	}
	q := u.Query()
	for _, key := range []string{"password", "pass", "pwd", "sslpassword"} {
		q.Del(key)
	}
	u.RawQuery = q.Encode()
	return u.String()
}
