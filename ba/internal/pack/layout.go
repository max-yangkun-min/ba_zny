package pack

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
)

type queryer interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
	QueryRowContext(context.Context, string, ...any) *sql.Row
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

// Match the existing account write pattern: PostgreSQL account advisory lock,
// SQLite BEGIN IMMEDIATE. Validation and immutable publication share the lock.
func (s *Store) write(ctx context.Context, user string, work func(queryer) error) error {
	conn, e := s.DB.Conn(ctx)
	if e != nil {
		return e
	}
	defer conn.Close()
	if s.Postgres {
		tx, e := conn.BeginTx(ctx, nil)
		if e != nil {
			return e
		}
		defer tx.Rollback()
		if _, e = tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock(hashtextextended($1,0))", "pack:"+user); e != nil {
			return e
		}
		if e = work(tx); e != nil {
			return e
		}
		return tx.Commit()
	}
	if _, e = conn.ExecContext(ctx, "BEGIN IMMEDIATE"); e != nil {
		return e
	}
	defer func() {
		cleanup, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		_, _ = conn.ExecContext(cleanup, "ROLLBACK")
	}()
	if e = work(conn); e != nil {
		return e
	}
	_, e = conn.ExecContext(ctx, "COMMIT")
	return e
}

func (s *Store) ApplyLayout(ctx context.Context, user string, ops []Operation) (Profile, error) {
	if len(ops) == 0 {
		return Profile{}, fmt.Errorf("请提供要调整的界面项目")
	}
	e := s.write(ctx, user, func(q queryer) error {
		packages, e := s.list(ctx, q, user)
		if e != nil {
			return e
		}
		base, e := s.base(ctx, q)
		if e != nil {
			return e
		}
		m := Manifest{Name: "my-layout", Version: uuid.NewString(), Title: "我的布局", Layout: ops}
		raw, _ := json.Marshal(m)
		if _, e = Parse(raw, nil, false); e != nil {
			return e
		}
		previous := 0
		for _, p := range packages {
			if p.Enabled && p.Source == "user" && p.Manifest.Name == "my-layout" {
				previous = len(p.Manifest.Layout)
				m.Layout = append(append([]Operation{}, p.Manifest.Layout...), ops...)
			}
		}
		raw, _ = json.Marshal(m)
		if _, e = Parse(raw, nil, false); e != nil {
			return e
		}
		// Validate the candidate in the same final layer order used by Profile.
		// Only new operations fail this write; stale optional-package references
		// in earlier operations remain warnings rather than blocking unrelated work.
		candidate := slices.DeleteFunc(slices.Clone(packages), func(p Package) bool { return p.Manifest.Name == "my-layout" })
		candidate = append(candidate, Package{Manifest: m, Enabled: true, Source: "user"})
		var warnings []string
		resolve(base, candidate, func(p Package, index int, message string) {
			if p.Source == "user" && p.Manifest.Name == "my-layout" && index >= previous {
				warnings = append(warnings, message)
			}
		})
		if len(warnings) > 0 {
			return fmt.Errorf("界面调整未保存：%s", strings.Join(warnings, "；"))
		}
		files := []byte(`{}`)
		sum := sha256.Sum256(append(append(append([]byte{}, raw...), '\n'), files...))
		return s.save(ctx, q, user, "user", m, raw, files, hex.EncodeToString(sum[:]), time.Now().UTC().Format(time.RFC3339Nano))
	})
	if e != nil {
		return Profile{}, e
	}
	return s.Profile(ctx, user)
}
