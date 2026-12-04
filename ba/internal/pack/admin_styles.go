package pack

import (
	"context"
	"database/sql"
	"fmt"
	"net/url"
	"slices"
	"strings"
)

type SkinHiddenEntry struct {
	ID    string `json:"id"`
	Title string `json:"title"`
}

type SkinHiddenGroup struct {
	Region  string            `json:"region"`
	Entries []SkinHiddenEntry `json:"entries"`
}

type SkinSummary struct {
	Summary
	SummaryText  string            `json:"summary"`
	Preview      string            `json:"preview"`
	Source       string            `json:"source"`
	Hidden       []string          `json:"hidden"`
	HiddenGroups []SkinHiddenGroup `json:"hidden_groups"`
	InUse        int               `json:"in_use"`
}

type SkinUploadPreview struct {
	Name         string            `json:"name"`
	Title        string            `json:"title"`
	Hidden       []string          `json:"hidden"`
	HiddenGroups []SkinHiddenGroup `json:"hidden_groups"`
	Appearance   Appearance        `json:"appearance"`
	Ignored      []string          `json:"ignored"`
}

func (s *Store) PreviewStyle(ctx context.Context, input PackageInput) (SkinUploadPreview, error) {
	out := SkinUploadPreview{Appearance: Appearance{Theme: "default", Detail: "normal"}}
	m, err := s.parseUploadedStyle(input)
	if err != nil {
		return out, err
	}
	if err := s.checkPlatformNameAvailable(ctx, s.DB, "style", m.Name); err != nil {
		return out, err
	}
	base := s.base()
	unit, err := s.unitInstall(ctx, s.DB)
	if err != nil {
		return out, err
	}
	out.Name, out.Title = m.Name, m.Title
	out.Ignored = append([]string{}, m.Warnings...)
	// Compare against the saved unit settings, including settings on pause.
	unit.Enabled = unit.Manifest.Name != ""
	before := resolve(base, []Package{unit})
	preview := resolve(base, []Package{unit, {Manifest: m, Source: "style", Enabled: true}})
	out.Hidden, out.HiddenGroups = compareSkinVisibility(before, preview)
	for _, warning := range preview.Warnings {
		if strings.HasPrefix(warning, m.Name+": ") {
			out.Ignored = append(out.Ignored, strings.TrimPrefix(warning, m.Name+": "))
		}
	}
	if m.Appearance != nil {
		out.Appearance = *m.Appearance
	}
	return out, nil
}

func compareSkinVisibility(before, after Profile) ([]string, []SkinHiddenGroup) {
	visible := map[string]bool{}
	for _, entries := range after.Regions {
		for _, entry := range entries {
			visible[entry.ID] = true
		}
	}
	hidden := []string{}
	seen := map[string]bool{}
	for _, entries := range before.Regions {
		for _, entry := range entries {
			if !visible[entry.ID] && !seen[entry.ID] {
				hidden = append(hidden, entry.Title)
				seen[entry.ID] = true
			}
		}
	}
	slices.Sort(hidden)
	groups := []SkinHiddenGroup{}
	for _, area := range []struct {
		name    string
		regions []string
	}{
		{"nav", []string{"nav"}},
		{"right", []string{"right"}},
		{"composer", []string{"composer", "composer.toolbar", "composer.more", "home"}},
		{"sidebar", []string{"sidebar.badges", "chat"}},
	} {
		group := SkinHiddenGroup{Region: area.name}
		for _, region := range area.regions {
			for _, entry := range before.Regions[region] {
				if !visible[entry.ID] && !entry.Reserved && entry.Title != "" && entry.Title != entry.ID {
					group.Entries = append(group.Entries, SkinHiddenEntry{ID: entry.ID, Title: entry.Title})
				}
			}
		}
		if len(group.Entries) > 0 {
			groups = append(groups, group)
		}
	}
	return hidden, groups
}

func skinPreviewURL(p Package) string {
	if p.Manifest.Preview == "" {
		return ""
	}
	href := (&url.URL{Path: "/api/styles/" + p.Manifest.Name + "/files/" + p.Manifest.Preview}).EscapedPath()
	if p.Source == "style" {
		href += "?v=" + url.QueryEscape(p.Manifest.Version)
	}
	return href
}

func (s *Store) adminSkins(ctx context.Context, packages []Package, settings Manifest) ([]SkinSummary, error) {
	base := s.base()
	unit := Package{Manifest: settings, Source: "unit", Enabled: true}
	before := resolve(base, []Package{unit})
	catalog := s.styleCatalog(packages)
	counts, err := s.skinCounts(ctx, catalog)
	if err != nil {
		return nil, err
	}
	out := []SkinSummary{}
	appendSkin := func(p Package) {
		m := p.Manifest
		after := resolve(base, []Package{unit, p})
		hidden, groups := compareSkinVisibility(before, after)
		out = append(out, SkinSummary{
			Summary: Summary{m.Name, m.Version, m.Title}, SummaryText: m.Summary, Preview: skinPreviewURL(p),
			Source: p.Source, Hidden: hidden, HiddenGroups: groups, InUse: counts[m.Name],
		})
	}
	for _, p := range s.Styles {
		appendSkin(p)
	}
	for _, p := range packages {
		if p.Source == "style" {
			appendSkin(p)
		}
	}
	slices.SortFunc(out, func(a, b SkinSummary) int { return strings.Compare(a.Name, b.Name) })
	return out, nil
}

func (s *Store) skinCounts(ctx context.Context, catalog styleCatalog) (map[string]int, error) {
	rows, err := s.DB.QueryContext(ctx, `SELECT p.value,count(*) FROM users u LEFT JOIN user_preferences p ON p.user_id=u.id AND p."key"=`+s.bind(1)+` GROUP BY p.value`, CurrentStyleKey)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	counts := map[string]int{}
	for rows.Next() {
		var name sql.NullString
		var count int
		if err := rows.Scan(&name, &count); err != nil {
			return nil, err
		}
		counts[catalog.resolveSelection(name.String)] += count
	}
	return counts, rows.Err()
}

func (s *Store) validateDefaultStyle(ctx context.Context, q queryer, name string) error {
	if name == "" || s.Styles[name].Enabled {
		return nil
	}
	var exists bool
	err := q.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM pack_install WHERE user_id=`+s.bind(1)+` AND name=`+s.bind(2)+` AND source='style' AND enabled=`+s.bind(3)+`)`, PlatformUser, name, true).Scan(&exists)
	if err == nil && !exists {
		return fmt.Errorf("默认皮肤不存在: %s", name)
	}
	return err
}
