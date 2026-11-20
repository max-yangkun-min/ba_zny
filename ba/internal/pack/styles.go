package pack

import (
	"context"
	"database/sql"
	"errors"
	"slices"
	"sort"
	"strings"
	"time"
)

const CurrentStyleKey = "style.current"

// CurrentStyle reads through the caller's transaction, including account writes.
func (s *Store) CurrentStyle(ctx context.Context, q queryer, user string) (string, error) {
	name, _, err := s.currentStyle(ctx, q, user)
	return name, err
}

func (s *Store) currentStyle(ctx context.Context, q queryer, user string) (string, string, error) {
	var name string
	err := q.QueryRowContext(ctx, `SELECT value FROM user_preferences WHERE user_id=`+s.bind(1)+` AND "key"=`+s.bind(2), user, CurrentStyleKey).Scan(&name)
	if errors.Is(err, sql.ErrNoRows) {
		return "clean", "", nil
	}
	if err != nil {
		return "", "", err
	}
	if _, ok := s.Styles[name]; s.Styles != nil && !ok {
		return "clean", "所选风格已不可用，已使用清爽版 (" + name + ")", nil
	}
	return name, "", nil
}

func (s *Store) composition(ctx context.Context, q queryer, user string) ([]Package, error) {
	name, warning, err := s.currentStyle(ctx, q, user)
	if err != nil {
		return nil, err
	}
	packages, err := s.list(ctx, q, user)
	if err != nil {
		return nil, err
	}
	hasFullLayout := slices.ContainsFunc(packages, func(p Package) bool { return p.Source == "user" && p.Manifest.Name == "my-layout.full" })
	active := packages[:0]
	for _, p := range packages {
		// Preserve the first release's layout only in full, without rewriting its
		// immutable release. A newer scoped layout (even disabled) supersedes it.
		if p.Source == "user" && p.Manifest.Name == "my-layout" {
			if name != "full" || hasFullLayout {
				continue
			}
			p.Manifest.Name = "my-layout.full"
		}
		if strings.HasPrefix(p.Manifest.Name, "my-layout.") && p.Manifest.Name != "my-layout."+name {
			continue
		}
		active = append(active, p)
	}
	if style, ok := s.Styles[name]; ok {
		if warning != "" {
			style.Manifest.Warnings = append(slices.Clone(style.Manifest.Warnings), warning)
		}
		active = append(active, style)
	}
	return active, nil
}

type StyleSummary struct {
	Name              string `json:"name"`
	Title             string `json:"title"`
	Summary           string `json:"summary"`
	Preview           string `json:"preview"`
	Current           bool   `json:"current"`
	HasTriggers       bool   `json:"has_triggers"`
	UnavailableReason string `json:"unavailable_reason,omitempty"`
}

func (s *Store) ListStyles(ctx context.Context, user string) ([]StyleSummary, error) {
	current, err := s.CurrentStyle(ctx, s.DB, user)
	if err != nil {
		return nil, err
	}
	base, err := s.base(ctx, s.DB)
	if err != nil {
		return nil, err
	}
	items := []StyleSummary{}
	for name, p := range s.Styles {
		preview := ""
		if p.Manifest.Preview != "" {
			preview = "/api/styles/" + name + "/files/" + p.Manifest.Preview
		}
		items = append(items, StyleSummary{name, p.Manifest.Title, p.Manifest.Summary, preview, name == current, len(p.Manifest.Triggers) > 0, styleUnavailableReason(p.Manifest, base)})
	}
	sort.Slice(items, func(i, j int) bool { return items[i].Name < items[j].Name })
	return items, nil
}

func (s *Store) SelectStyle(ctx context.Context, user, name string) (Profile, error) {
	return s.selectStyle(ctx, user, name, false)
}
func (s *Store) selectStyle(ctx context.Context, user, name string, reset bool) (Profile, error) {
	if _, ok := s.Styles[name]; !ok {
		return Profile{}, ErrNotFound
	}
	var profile Profile
	err := s.write(ctx, user, func(q queryer) error {
		base, err := s.base(ctx, q)
		if err != nil {
			return err
		}
		if reason := styleUnavailableReason(s.Styles[name].Manifest, base); reason != "" {
			return errors.New(reason)
		}

		_, err = q.ExecContext(ctx, `INSERT INTO user_preferences(user_id,"key",value) VALUES (`+s.bind(1)+`,`+s.bind(2)+`,`+s.bind(3)+`) ON CONFLICT(user_id,"key") DO UPDATE SET value=excluded.value`, user, CurrentStyleKey, name)
		if err != nil {
			return err
		}
		if reset {
			_, err = q.ExecContext(ctx, `UPDATE pack_install SET enabled=`+s.bind(1)+`,updated_at=`+s.bind(2)+` WHERE user_id=`+s.bind(3)+` AND source IN ('fixture','user') AND (name='my-layout.clean' OR (name <> 'my-layout' AND name NOT LIKE 'my-layout.%')) AND enabled=`+s.bind(4), false, time.Now().UTC().Format(time.RFC3339Nano), user, true)
			if err != nil {
				return err
			}
		}
		profile, err = s.profile(ctx, q, user)
		return err
	})
	return profile, err
}

// StyleFile includes previews of inactive styles. It never reads a request path
// from disk: all allowed files were loaded and checked at startup.
func (s *Store) StyleFile(name, path string) (string, error) {
	if !FilePath(path) {
		return "", ErrNotFound
	}
	p, ok := s.Styles[name]
	if !ok {
		return "", ErrNotFound
	}
	content, ok := p.Files[path]
	if !ok {
		return "", ErrNotFound
	}
	return content, nil
}

// ActivePackages is the same account composition used by Profile and runner tools.
func (s *Store) ActivePackages(ctx context.Context, user string) ([]Package, error) {
	packages, err := s.composition(ctx, s.DB, user)
	return slices.DeleteFunc(packages, func(p Package) bool { return !p.Enabled }), err
}

// A default-hidden entry can be shown by a style. An explicit administrator hide
// wins, including for an already selected style, without changing stored data.
func styleUnavailableReason(style Manifest, base Manifest) string {
	if slices.Contains(base.adminHidden, style.Landing) {
		return "本单位未开放协同，讨论室暂不可用。"
	}
	return ""
}
