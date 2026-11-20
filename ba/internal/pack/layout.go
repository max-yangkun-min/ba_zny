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

// withoutPersonal retains installed extensions while removing the final personal layer.
func withoutPersonal(packages []Package) []Package {
	return slices.DeleteFunc(slices.Clone(packages), func(p Package) bool { return p.Source == "user" && strings.HasPrefix(p.Manifest.Name, "my-layout.") })
}

// validateUserLayout lets a user package place the navigation pages it ships.
// Parse requires every user component to be a navigation page, so without this
// the page could never be reached. Changes to anything else stay limited to
// hiding or restoring what the current style offers.
func validateUserLayout(base Manifest, packages []Package, m Manifest) error {
	others := []Operation{}
	for _, op := range m.Layout {
		id := op.Target
		if id == "" {
			id = op.Component
		}
		if !slices.ContainsFunc(m.Components, func(c Component) bool { return c.ID == id }) {
			others = append(others, op)
		} else if op.Region != "" && op.Region != "nav" {
			return fmt.Errorf("扩展页面只能放在导航中：%s", id)
		}
	}
	return validatePersonal(base, packages, others)
}

func validatePersonal(base Manifest, packages []Package, ops []Operation) error {
	defaults := Resolve(base, withoutPersonal(packages))
	for _, op := range ops {
		if (op.Op != "hide" && op.Op != "show") || op.Region != "" || op.After != "" || op.Component != "" || op.First {
			return fmt.Errorf("个人小改动只能隐藏或恢复当前风格已有的界面项")
		}
		if !slices.ContainsFunc(defaults.Adjustments, func(a Adjustment) bool { return a.ID == op.Target }) {
			return fmt.Errorf("此界面项不在当前风格可调整的范围内：%s", op.Target)
		}
	}
	return nil
}

func (s *Store) ApplyLayout(ctx context.Context, user string, ops []Operation) (Profile, error) {
	if len(ops) == 0 {
		return Profile{}, fmt.Errorf("请提供要调整的界面项目")
	}
	var profile Profile
	err := s.write(ctx, user, func(q queryer) error {
		packages, err := s.composition(ctx, q, user)
		if err != nil {
			return err
		}
		base, err := s.base(ctx, q)
		if err != nil {
			return err
		}
		if err = validatePersonal(base, packages, ops); err != nil {
			return err
		}
		style, err := s.CurrentStyle(ctx, q, user)
		if err != nil {
			return err
		}
		name := "my-layout." + style
		m := Manifest{Name: name, Version: uuid.NewString(), Title: "我的小改动"}
		for _, p := range packages {
			if p.Enabled && p.Source == "user" && p.Manifest.Name == name {
				m.Layout = slices.Clone(p.Manifest.Layout)
			}
		}
		// Restoring removes the personal override, preserving the style's original
		// position and region. Historical move/add operations remain readable.
		for _, op := range ops {
			m.Layout = slices.DeleteFunc(m.Layout, func(old Operation) bool { return old.Target == op.Target && (old.Op == "hide" || old.Op == "show") })
			if op.Op == "hide" || op.Target == "nav.store" {
				m.Layout = append(m.Layout, op)
			}
		}
		raw, _ := json.Marshal(m)
		if _, err = Parse(raw, nil, false); err != nil {
			return err
		}
		files := []byte(`{}`)
		sum := sha256.Sum256(append(append(slices.Clone(raw), '\n'), files...))
		if err = s.save(ctx, q, user, "user", m, raw, files, hex.EncodeToString(sum[:]), time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
			return err
		}
		profile, err = s.profile(ctx, q, user)
		return err
	})
	return profile, err
}

// RestoreLayout clears only this style's personal overrides. The legacy full
// install is disabled too, otherwise it would reappear when a scoped row is absent.
func (s *Store) RestoreLayout(ctx context.Context, user string) (Profile, error) {
	var profile Profile
	err := s.write(ctx, user, func(q queryer) error {
		style, err := s.CurrentStyle(ctx, q, user)
		if err != nil {
			return err
		}
		names := []string{"my-layout." + style}
		if style == "full" {
			names = append(names, "my-layout")
		}
		for _, name := range names {
			if _, err = q.ExecContext(ctx, `UPDATE pack_install SET enabled=`+s.bind(1)+`,updated_at=`+s.bind(2)+` WHERE user_id=`+s.bind(3)+` AND name=`+s.bind(4)+` AND source='user' AND enabled=`+s.bind(5), false, time.Now().UTC().Format(time.RFC3339Nano), user, name, true); err != nil {
				return err
			}
		}
		profile, err = s.profile(ctx, q, user)
		return err
	})
	return profile, err
}
