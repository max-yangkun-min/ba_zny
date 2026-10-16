package visits

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"path/filepath"
	"strings"

	_ "modernc.org/sqlite"
)

type store struct {
	db *sql.DB
}

var statsStatements = []string{
	`CREATE TABLE IF NOT EXISTS daily_stats (
		day TEXT PRIMARY KEY,
		pv  INTEGER NOT NULL,
		uv  INTEGER NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS daily_visitors (
		day        TEXT NOT NULL,
		visitor_id TEXT NOT NULL,
		PRIMARY KEY (day, visitor_id)
	)`,
	`CREATE TABLE IF NOT EXISTS totals (
		id INTEGER PRIMARY KEY CHECK (id = 1),
		pv INTEGER NOT NULL
	)`,
	`INSERT OR IGNORE INTO totals (id, pv) VALUES (1, 0)`,
}

func openStore(path string) (*store, error) {
	absolute, err := filepath.Abs(path)
	if err != nil {
		return nil, fmt.Errorf("resolve statistics path: %w", err)
	}
	dsnPath := filepath.ToSlash(absolute)
	if !strings.HasPrefix(dsnPath, "/") {
		dsnPath = "/" + dsnPath
	}
	params := url.Values{"_pragma": {"busy_timeout=5000", "journal_mode=WAL", "synchronous=NORMAL"}}
	database, err := sql.Open("sqlite", (&url.URL{Scheme: "file", Path: dsnPath, RawQuery: params.Encode()}).String())
	if err != nil {
		return nil, fmt.Errorf("open statistics database: %w", err)
	}
	database.SetMaxOpenConns(1)
	database.SetMaxIdleConns(1)
	for _, statement := range statsStatements {
		if _, err := database.Exec(statement); err != nil {
			_ = database.Close()
			return nil, fmt.Errorf("create statistics schema: %w", err)
		}
	}
	return &store{db: database}, nil
}

func (s *store) close() error {
	return s.db.Close()
}

func (s *store) total(ctx context.Context) (int64, error) {
	var total int64
	if err := s.db.QueryRowContext(ctx, `SELECT pv FROM totals WHERE id = 1`).Scan(&total); err != nil {
		return 0, fmt.Errorf("read visit total: %w", err)
	}
	return total, nil
}

func (s *store) dailyPV(ctx context.Context, day string) (int64, error) {
	var pv int64
	err := s.db.QueryRowContext(ctx, `SELECT pv FROM daily_stats WHERE day = ?`, day).Scan(&pv)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, nil
	}
	if err != nil {
		return 0, fmt.Errorf("read daily page views: %w", err)
	}
	return pv, nil
}

func (s *store) visitors(ctx context.Context, day string) (map[string]struct{}, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT visitor_id FROM daily_visitors WHERE day = ?`, day)
	if err != nil {
		return nil, fmt.Errorf("read daily visitors: %w", err)
	}
	defer rows.Close()
	visitors := make(map[string]struct{})
	for rows.Next() {
		var visitor string
		if err := rows.Scan(&visitor); err != nil {
			return nil, fmt.Errorf("read daily visitors: %w", err)
		}
		visitors[visitor] = struct{}{}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("read daily visitors: %w", err)
	}
	return visitors, nil
}

func (s *store) pruneVisitorsBefore(ctx context.Context, day string) error {
	if _, err := s.db.ExecContext(ctx, `DELETE FROM daily_visitors WHERE day < ?`, day); err != nil {
		return fmt.Errorf("prune old visitors: %w", err)
	}
	return nil
}

func (s *store) commit(ctx context.Context, batches []pendingDay) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin statistics transaction: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	insert, err := tx.PrepareContext(ctx, `INSERT OR IGNORE INTO daily_visitors (day, visitor_id) VALUES (?, ?)`)
	if err != nil {
		return fmt.Errorf("prepare visitor insert: %w", err)
	}
	defer func() { _ = insert.Close() }()
	var total int64
	for _, batch := range batches {
		var inserted int64
		for _, visitor := range batch.visitors {
			result, err := insert.ExecContext(ctx, batch.label, visitor)
			if err != nil {
				return fmt.Errorf("store visitor: %w", err)
			}
			affected, err := result.RowsAffected()
			if err != nil {
				return fmt.Errorf("store visitor: %w", err)
			}
			inserted += affected
		}
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO daily_stats (day, pv, uv) VALUES (?, ?, ?)
			 ON CONFLICT(day) DO UPDATE SET pv = pv + excluded.pv, uv = uv + excluded.uv`,
			batch.label, batch.pv, inserted); err != nil {
			return fmt.Errorf("store daily statistics: %w", err)
		}
		total += batch.pv
	}
	if total > 0 {
		if _, err := tx.ExecContext(ctx, `UPDATE totals SET pv = pv + ? WHERE id = 1`, total); err != nil {
			return fmt.Errorf("store visit total: %w", err)
		}
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit statistics: %w", err)
	}
	return nil
}
