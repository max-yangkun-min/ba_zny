package pack

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
)

// The administrator's existing navigation preference is shared with Python in
// user_preferences. Read it directly, including in the layout write transaction.
func (s *Store) base(ctx context.Context, q queryer) (Manifest, error) {
	var raw sql.NullString
	err := q.QueryRowContext(ctx, `SELECT value FROM user_preferences WHERE user_id=`+s.bind(1)+` AND "key"=`+s.bind(2), "__platform__", "nav.runtime_config").Scan(&raw)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return Manifest{}, err
	}
	var config struct {
		Tabs []struct {
			ID      string `json:"id"`
			Visible *bool  `json:"visible"`
			URL     string `json:"url"`
			Name    string `json:"name"`
		} `json:"tabs"`
	}
	// Match NavSettingsStore: missing or malformed saved settings use defaults.
	if json.Unmarshal([]byte(raw.String), &config) != nil {
		config.Tabs = nil
	}
	base := s.Original
	base.Components = slices.Clone(base.Components)
	base.Regions = make(map[string][]string, len(s.Original.Regions))
	for region, ids := range s.Original.Regions {
		base.Regions[region] = slices.Clone(ids)
	}
	known := map[string]bool{}
	for _, id := range s.Original.Regions["nav"] {
		known[id] = true
	}
	seen := map[string]bool{}
	nav := []string{}
	for _, tab := range config.Tabs {
		id := "nav." + tab.ID
		if seen[id] || tab.ID == "" {
			continue
		}
		if known[id] && id != "nav.store" {
			seen[id] = true
			if tab.Visible == nil || *tab.Visible {
				nav = append(nav, id)
			} else {
				base.adminHidden = append(base.adminHidden, id)
			}
		} else if tab.URL != "" {
			seen[id] = true
			if tab.Visible != nil && !*tab.Visible {
				continue
			}
			// Administrator links retain their existing renderer and cannot be changed
			// by packs; including their position preserves the original mixed ordering.
			linkID := "admin-link." + tab.ID
			base.Components = append(base.Components, Component{ID: linkID, Title: tab.Name, Regions: []string{"nav"}, Reserved: true})
			nav = append(nav, linkID)
		}
	}
	for _, id := range s.Original.Regions["nav"] {
		// Collaboration is opt-in: keep it in the component catalog so a style
		// can explicitly show it, but out of the default effective navigation.
		if !seen[id] && id != "nav.store" && id != "nav.group-chat" {
			nav = append(nav, id)
		}
	}
	// The optional store group occupies the first member's administrator position.
	// Its existence and any later move/hide come from the resulting profile.
	at := len(nav)
	for i, id := range nav {
		if slices.Contains([]string{"nav.skills", "nav.knowledge", "nav.apps"}, id) {
			at = i
			break
		}
	}
	if known["nav.store"] {
		nav = slices.Insert(nav, at, "nav.store")
	}
	base.Regions["nav"] = nav
	return base, nil
}
