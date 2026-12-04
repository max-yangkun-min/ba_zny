package pack

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"time"
)

var ErrUnitChanged = errors.New("单位设置已更新，请刷新后重试")

type PackageInput struct {
	Manifest json.RawMessage   `json:"manifest"`
	Files    map[string]string `json:"files"`
}

type UnitOverview struct {
	Miniapps []MiniappPreview `json:"miniapps"`
	Settings Manifest         `json:"settings"`
	Version  string           `json:"version"`
	Paused   bool             `json:"paused"`
	Warnings []string         `json:"warnings"`
	Styles   []SkinSummary    `json:"styles"`
}

func defaultUnitManifest() json.RawMessage {
	return json.RawMessage(`{"name":"unit","kind":"unit","title":"单位设置"}`)
}

func (s *Store) unitInstall(ctx context.Context, q queryer) (Package, error) {
	p, _, err := s.platformInstall(ctx, q, UnitName, "unit")
	if errors.Is(err, ErrNotFound) {
		return Package{}, nil
	}
	return p, err
}

func (s *Store) UnitOverview(ctx context.Context, user string) (UnitOverview, error) {
	out := UnitOverview{Version: "0", Warnings: []string{}, Styles: []SkinSummary{}}
	out.Settings, _ = ReadStoredManifest(defaultUnitManifest())
	packages, err := s.list(ctx, s.DB, PlatformUser, false)
	if err != nil {
		return out, err
	}
	for _, p := range packages {
		m := p.Manifest
		switch p.Source {
		case "unit":
			out.Settings, out.Version, out.Paused = m, m.Version, !p.Enabled
			out.Settings.Version = ""
		}
	}
	apps := s.miniappCatalog(packages)
	out.Miniapps = []MiniappPreview{}
	for _, name := range slices.Sorted(maps.Keys(apps)) {
		out.Miniapps = append(out.Miniapps, apps[name].Manifest.miniappPreview(s.Miniapps[name].Enabled))
	}
	out.Styles, err = s.adminSkins(ctx, packages, out.Settings)
	if err != nil {
		return out, err
	}
	if !out.Paused && out.Version != "0" {
		base := s.base()
		out.Warnings = resolve(base, []Package{{Enabled: true, Source: "unit", Manifest: out.Settings}}).Warnings
	}
	out.Settings = out.Settings.validatedCopy(s.Original.copyDefinitions)
	return out, nil
}

func unitPatchField(key string) bool {
	switch key {
	case "default_style", "locks", "strings", "layout", "components", "styles", "miniapps", "home", "skills_market_and_mine":
		return true
	default:
		return false
	}
}

// The version check applies even to clients that omit If-Match, so concurrent
// changes cannot replace a field of an older form.
func (s *Store) PatchUnit(ctx context.Context, expected string, fields map[string]json.RawMessage) error {
	if len(fields) == 0 {
		return fmt.Errorf("请选择要保存的单位设置")
	}
	for key := range fields {
		if !unitPatchField(key) {
			return fmt.Errorf("此字段不能通过单位设置修改: %s", key)
		}
	}
	if expected == "" {
		before, err := s.unitInstall(ctx, s.DB)
		if err != nil {
			return err
		}
		expected = before.Manifest.Version
		if expected == "" {
			expected = "0"
		}
	}
	return s.write(ctx, PlatformUser, func(q queryer) error {
		p, err := s.unitInstall(ctx, q)
		if err != nil {
			return err
		}
		version := p.Manifest.Version
		raw := defaultUnitManifest()
		if version == "" {
			version = "0"
		} else {
			raw, err = marshalPlatformJSON(p.Manifest)
			if err != nil {
				return err
			}
		}
		if version != expected {
			return ErrUnitChanged
		}
		var manifest map[string]json.RawMessage
		if err := json.Unmarshal(raw, &manifest); err != nil {
			return err
		}
		for key, value := range fields {
			manifest[key] = value
		}
		raw, err = marshalPlatformJSON(manifest)
		if err != nil {
			return err
		}
		if err := s.savePlatform(ctx, q, "unit", raw, nil); err != nil {
			return err
		}
		return s.checkInstalledDeliverySize(ctx, q)
	})
}

func (s *Store) SetUnitPaused(ctx context.Context, paused bool) (bool, error) {
	var changed bool
	err := s.write(ctx, PlatformUser, func(q queryer) error {
		p, err := s.unitInstall(ctx, q)
		if err != nil {
			return err
		}
		if p.Manifest.Name == "" {
			if !paused {
				return nil
			}
			if err := s.savePlatform(ctx, q, "unit", defaultUnitManifest(), nil); err != nil {
				return err
			}
		} else if p.Enabled == !paused {
			return nil
		}
		changed, err = s.setPlatformEnabled(ctx, q, UnitName, "unit", !paused)
		return err
	})
	return changed && err == nil, err
}

func (s *Store) setPlatformEnabled(ctx context.Context, q queryer, name, source string, enabled bool) (bool, error) {
	res, err := q.ExecContext(ctx, `UPDATE pack_install SET enabled=`+s.bind(1)+`,updated_at=`+s.bind(2)+
		` WHERE user_id=`+s.bind(3)+` AND name=`+s.bind(4)+` AND source=`+s.bind(5)+` AND enabled<>`+s.bind(6),
		enabled, platformTime(), PlatformUser, name, source, enabled)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	return n > 0, err
}
func platformTime() string { return time.Now().UTC().Format(time.RFC3339Nano) }

func checkUpdated(result sql.Result, err error) error {
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err == nil && n == 0 {
		return ErrNotFound
	}
	return err
}
