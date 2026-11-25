package pack

import (
	"context"
	"database/sql"
	"errors"
	"maps"
	"slices"
	"sort"
	"strings"
)

const CurrentStyleKey = "style.current"
const cleanStyle = "clean"

var ErrStyleLocked = errors.New("本单位已统一皮肤")

type styleCatalog struct {
	styles map[string]Package
	unit   *Manifest
	paused bool
}

func (s *Store) styleCatalog(packages []Package) styleCatalog {
	catalog := styleCatalog{styles: s.Styles}
	hasLibrary := false
	catalog.paused = slices.ContainsFunc(packages, func(p Package) bool { return p.Source == "unit" && !p.Enabled })
	for _, p := range packages {
		switch p.Source {
		case "unit":
			if p.Enabled {
				m := p.Manifest
				catalog.unit = &m
			}
		case "style":
			if catalog.paused {
				continue
			}
			if !hasLibrary {
				catalog.styles = make(map[string]Package, len(s.Styles)+1)
				maps.Copy(catalog.styles, s.Styles)
				hasLibrary = true
			}
			catalog.styles[p.Manifest.Name] = p
		}
	}
	return catalog
}

func (s *Store) loadStyleCatalog(ctx context.Context, q queryer) (styleCatalog, error) {
	packages, err := s.list(ctx, q, PlatformUser, false)
	return s.styleCatalog(packages), err
}

func (c styleCatalog) locked() bool {
	return c.unit != nil && c.unit.Locks != nil && c.unit.Locks.Style
}

func (c styleCatalog) selectable(name string) bool {
	p := c.styles[name]
	// Until PR-C moves the built-in apps, their packages are listed as skins.
	if c.paused && p.Source == "builtin" && (len(p.Manifest.Components) > 0 || len(p.Manifest.Triggers) > 0) {
		return false
	}
	return p.Enabled && (c.unit == nil || c.unit.Styles == nil || !slices.Contains(c.unit.Styles.Unavailable, name))
}

func (c styleCatalog) resolveSelection(name string) string {
	if !c.locked() && c.selectable(name) {
		return name
	}
	return c.defaultStyle()
}

func (c styleCatalog) defaultStyle() string {
	if c.unit != nil && c.selectable(c.unit.DefaultStyle) {
		return c.unit.DefaultStyle
	}
	return cleanStyle
}

// CurrentStyle reads through the caller's transaction, including account writes.
func (s *Store) CurrentStyle(ctx context.Context, q queryer, user string) (string, error) {
	catalog, err := s.loadStyleCatalog(ctx, q)
	if err != nil {
		return "", err
	}
	name, _, err := s.currentStyle(ctx, q, user, catalog)
	return name, err
}

func (s *Store) currentStyle(ctx context.Context, q queryer, user string, catalog styleCatalog) (string, string, error) {
	fallback := catalog.defaultStyle()
	if catalog.locked() {
		return fallback, "", nil
	}
	var name string
	err := q.QueryRowContext(ctx, `SELECT value FROM user_preferences WHERE user_id=`+s.bind(1)+` AND "key"=`+s.bind(2), user, CurrentStyleKey).Scan(&name)
	if errors.Is(err, sql.ErrNoRows) {
		return fallback, "", nil
	}
	if err != nil {
		return "", "", err
	}
	if catalog.styles != nil && !catalog.selectable(name) {
		message := "所选皮肤已不可用，已使用清爽版"
		if fallback != cleanStyle {
			message = "所选皮肤已不可用，已使用单位默认皮肤"
		}
		return fallback, message + " (" + name + ")", nil
	}
	return name, "", nil
}

func (s *Store) composition(ctx context.Context, q queryer, user string) ([]Package, error) {
	packages, err := s.compositionMetadata(ctx, q, user)
	if err != nil {
		return nil, err
	}
	return packages, s.loadFiles(ctx, q, packages)
}

func (s *Store) compositionMetadata(ctx context.Context, q queryer, user string) ([]Package, error) {
	packages, err := s.list(ctx, q, user, false)
	if err != nil {
		return nil, err
	}
	catalog := s.styleCatalog(packages)
	name, warning, err := s.currentStyle(ctx, q, user, catalog)
	if err != nil {
		return nil, err
	}
	style := catalog.styles[name]
	hasFullLayout := slices.ContainsFunc(packages, func(p Package) bool { return p.Source == "user" && p.Manifest.Name == "my-layout.full" })
	active := packages[:0]
	for _, p := range packages {
		if !p.Enabled || p.Source == "style" || (catalog.unit != nil && p.Manifest.Name == UnitName && p.Source != "unit") ||
			(style.Source == "style" && p.Manifest.Name == name) {
			continue
		}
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
	if style.Enabled {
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
	Source            string `json:"source"`
	Default           bool   `json:"default"`
}

type StyleList struct {
	Items  []StyleSummary `json:"items"`
	Locked bool           `json:"locked,omitempty"`
}

func (s *Store) ListStyles(ctx context.Context, user string) (StyleList, error) {
	catalog, err := s.loadStyleCatalog(ctx, s.DB)
	if err != nil {
		return StyleList{}, err
	}
	current, _, err := s.currentStyle(ctx, s.DB, user, catalog)
	if err != nil {
		return StyleList{}, err
	}
	base, err := s.base(ctx, s.DB)
	if err != nil {
		return StyleList{}, err
	}
	list := StyleList{Items: []StyleSummary{}, Locked: catalog.locked()}
	for name, p := range catalog.styles {
		if !catalog.selectable(name) || (list.Locked && name != current) {
			continue
		}
		list.Items = append(list.Items, StyleSummary{
			Name: name, Title: p.Manifest.Title, Summary: p.Manifest.Summary, Preview: skinPreviewURL(p),
			Current: name == current, HasTriggers: len(p.Manifest.Triggers) > 0, UnavailableReason: styleUnavailableReason(name, base),
			Source: p.Source, Default: name == catalog.defaultStyle(),
		})
	}
	sort.Slice(list.Items, func(i, j int) bool { return list.Items[i].Name < list.Items[j].Name })
	return list, nil
}

func (s *Store) SelectStyle(ctx context.Context, user, name string) (Profile, error) {
	var profile Profile
	err := s.write(ctx, user, func(q queryer) error {
		catalog, err := s.loadStyleCatalog(ctx, q)
		if err != nil {
			return err
		}
		if catalog.locked() {
			return ErrStyleLocked
		}
		if !catalog.selectable(name) {
			return ErrNotFound
		}
		base, err := s.base(ctx, q)
		if err != nil {
			return err
		}
		if reason := styleUnavailableReason(name, base); reason != "" {
			return errors.New(reason)
		}
		if _, err = q.ExecContext(ctx, `INSERT INTO user_preferences(user_id,"key",value) VALUES (`+s.bind(1)+`,`+s.bind(2)+`,`+s.bind(3)+`) ON CONFLICT(user_id,"key") DO UPDATE SET value=excluded.value`, user, CurrentStyleKey, name); err != nil {
			return err
		}
		profile, err = s.profile(ctx, q, user)
		return err
	})
	return profile, err
}

// Reset returns to the deployment default. A locked style never overwrites the
// user's saved choice, so it can be restored when the administrator unlocks it.
func (s *Store) Reset(ctx context.Context, user string) (Profile, error) {
	var profile Profile
	err := s.write(ctx, user, func(q queryer) error {
		catalog, err := s.loadStyleCatalog(ctx, q)
		if err != nil {
			return err
		}
		name := catalog.defaultStyle()
		if !catalog.locked() {
			if _, err := q.ExecContext(ctx, `DELETE FROM user_preferences WHERE user_id=`+s.bind(1)+` AND "key"=`+s.bind(2), user, CurrentStyleKey); err != nil {
				return err
			}
		}
		if _, err := q.ExecContext(ctx, `UPDATE pack_install SET enabled=`+s.bind(1)+`,updated_at=`+s.bind(2)+
			` WHERE user_id=`+s.bind(3)+` AND source IN ('fixture','user') AND enabled=`+s.bind(4)+
			` AND (name=`+s.bind(5)+` OR (name='my-layout' AND `+s.bind(6)+`) OR (name <> 'my-layout' AND name NOT LIKE 'my-layout.%'))`,
			false, platformTime(), user, true, "my-layout."+name, name == "full"); err != nil {
			return err
		}
		profile, err = s.profile(ctx, q, user)
		return err
	})
	return profile, err
}

// StyleFile includes previews of styles that are enabled but not selected.
func (s *Store) StyleFile(ctx context.Context, name, path string) (string, error) {
	if !FilePath(path) {
		return "", ErrNotFound
	}
	p, ok := s.Styles[name]
	if !ok {
		var err error
		p, _, err = s.platformInstall(ctx, s.DB, name, "style")
		if err != nil {
			return "", err
		}
	}
	if !p.Enabled || path != p.Manifest.Preview {
		return "", ErrNotFound
	}
	return packageFile(p, path)
}

// StyleActivation exposes the same selection rule to records, hooks and queued
// event delivery, using their transaction when one is already open.
func (s *Store) StyleActivation(ctx context.Context, q queryer, user, name string) (Package, bool, error) {
	if _, builtin := s.Styles[name]; !builtin {
		// The common account-package path can skip reading all platform packages.
		var installed bool
		err := q.QueryRowContext(ctx, "SELECT EXISTS (SELECT 1 FROM pack_install WHERE user_id="+s.bind(1)+" AND name="+s.bind(2)+" AND source='style')", PlatformUser, name).Scan(&installed)
		if err != nil || !installed {
			return Package{}, false, err
		}
	}
	catalog, err := s.loadStyleCatalog(ctx, q)
	if err != nil {
		return Package{}, false, err
	}
	p, ok := catalog.styles[name]
	if !ok || !catalog.selectable(name) {
		return p, false, nil
	}
	current, _, err := s.currentStyle(ctx, q, user, catalog)
	if err != nil || current != name {
		return p, false, err
	}
	selected := []Package{p}
	if err = s.loadFiles(ctx, q, selected); err != nil {
		return Package{}, false, err
	}
	return selected[0], true, nil
}

// ActivePackages is the same account composition used by Profile and runner tools.
func (s *Store) ActivePackages(ctx context.Context, user string) ([]Package, error) {
	packages, err := s.composition(ctx, s.DB, user)
	return slices.DeleteFunc(packages, func(p Package) bool { return !p.Enabled }), err
}

// A default-hidden entry can be shown by a style. An explicit administrator hide
// wins, including for an already selected style, without changing stored data.
func styleUnavailableReason(name string, base Manifest) string {
	if name == "discussion-room" && slices.Contains(base.adminHidden, "nav.group-chat") {
		return "本单位未开放协同，讨论室暂不可用。"
	}
	return ""
}
