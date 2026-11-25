// Package packstate shares transaction and SQL binding rules for account pack data.
package packstate

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/pack"
)

type SQL interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

type Store struct {
	DB       *sql.DB
	Postgres bool
	Packs    *pack.Store
}

var ErrUnavailable = errors.New("百变包未启用或不存在")
var ErrStyleInactive = fmt.Errorf("%w: 风格未启用", ErrUnavailable)

func (s Store) Package(ctx context.Context, q SQL, user, name string) (pack.Package, error) {
	if s.Packs != nil {
		if _, builtin := s.Packs.Styles[name]; builtin {
			return s.stylePackage(ctx, q, user, name)
		}
	}

	var raw, files, version string
	var p pack.Package
	err := q.QueryRowContext(ctx, s.Bind(`SELECT v.manifest,v.files,i.version FROM pack_install i JOIN pack_version v ON i.name=v.name AND i.version=v.version WHERE i.user_id=? AND i.name=? AND i.enabled=? AND i.source='fixture'`), user, name, true).Scan(&raw, &files, &version)
	if errors.Is(err, sql.ErrNoRows) {
		if s.Packs != nil {
			return s.stylePackage(ctx, q, user, name)
		}
		return p, ErrUnavailable
	}
	if err != nil {
		return p, err
	}
	if err = json.Unmarshal([]byte(files), &p.Files); err != nil {
		return p, err
	}
	p.Manifest, err = pack.ReadStoredManifest([]byte(raw))
	p.Manifest.Name, p.Manifest.Version = name, version
	return p, err
}

func (s Store) stylePackage(ctx context.Context, q SQL, user, name string) (pack.Package, error) {
	p, active, err := s.Packs.StyleActivation(ctx, q, user, name)
	if err != nil {
		return p, err
	}
	if p.Manifest.Name == "" {
		return p, ErrUnavailable
	}
	if !active {
		return p, ErrStyleInactive
	}
	return p, nil
}

func (s Store) Bind(query string) string {
	if !s.Postgres {
		return query
	}
	n := 0
	var out strings.Builder
	for _, r := range query {
		if r == '?' {
			n++
			fmt.Fprintf(&out, "$%d", n)
		} else {
			out.WriteRune(r)
		}
	}
	return out.String()
}

// Write serializes mutations for a user's pack across all gateway replicas.
// Never call a second database operation outside q inside work (SQLite has one
// connection), and keep external service calls outside this transaction.
func (s Store) Write(ctx context.Context, user, pack string, work func(SQL) error) error {
	conn, err := s.DB.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	if s.Postgres {
		tx, err := conn.BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		if _, err = tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock(hashtextextended($1,0))", "pack:"+user+":"+pack); err != nil {
			return err
		}
		if err = work(tx); err != nil {
			return err
		}
		return tx.Commit()
	}
	if _, err = conn.ExecContext(ctx, "BEGIN IMMEDIATE"); err != nil {
		return err
	}
	defer func() {
		cleanup, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		_, _ = conn.ExecContext(cleanup, "ROLLBACK")
	}()
	if err = work(conn); err != nil {
		return err
	}
	_, err = conn.ExecContext(ctx, "COMMIT")
	return err
}
