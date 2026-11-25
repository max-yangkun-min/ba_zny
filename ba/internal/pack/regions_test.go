package pack

import (
	"context"
	"fmt"
	"slices"
	"testing"
)

func TestShellRegionsAndReservedControls(t *testing.T) {
	base := original(t)
	p := Resolve(base, nil)
	if len(p.Regions["settings"]) != 6 || len(p.Regions["settings.advanced"]) != 2 || len(p.Regions["composer"]) != 7 || len(p.Regions["sidebar.badges"]) != 1 {
		t.Fatal(p.Regions)
	}
	m := Manifest{Name: "arrange", Version: "1", Title: "界面", Layout: []Operation{{Op: "move", Target: "settings.runtime", Region: "settings.advanced"}, {Op: "move", Target: "composer.model", Region: "composer.more"}, {Op: "hide", Target: "sidebar.version"}, {Op: "hide", Target: "settings.style"}, {Op: "hide", Target: "composer.send"}}}
	p = Resolve(base, []Package{{Manifest: m, Enabled: true, Source: "user"}})
	if len(p.Regions["settings.advanced"]) != 3 || !slices.ContainsFunc(p.Regions["settings.advanced"], func(c Component) bool { return c.ID == "settings.runtime" }) || len(p.Regions["composer.more"]) != 1 || p.Regions["composer.more"][0].ID != "composer.model" {
		t.Fatal(p)
	}
	if !slices.Contains(p.Hidden, "sidebar.version") || slices.Contains(p.Hidden, "settings.style") || slices.Contains(p.Hidden, "composer.send") || len(p.Warnings) != 2 {
		t.Fatal(p)
	}
}

func TestStoreGroupingComesOnlyFromPersonalLayout(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(fmt.Sprint(pg), func(t *testing.T) {
			s := styleStore(t, pg)
			ctx := context.Background()
			if _, err := s.SelectStyle(ctx, "alice", "full"); err != nil {
				t.Fatal(err)
			}
			before, err := s.Profile(ctx, "alice")
			if err != nil {
				t.Fatal(err)
			}
			if slices.ContainsFunc(before.Regions["nav"], func(c Component) bool { return c.ID == "nav.store" }) {
				t.Fatal("original store group is not hidden")
			}
			if _, err = s.DB.Exec(`INSERT INTO user_preferences(user_id,"key",value) VALUES('alice','ui.nav_store_group','true')`); err != nil {
				t.Fatal(err)
			}
			unchanged, err := s.Profile(ctx, "alice")
			if err != nil || unchanged.Version != before.Version {
				t.Fatal("retired preference still changes profile", err)
			}
			grouped, err := s.ApplyLayout(ctx, "alice", []Operation{{Op: "show", Target: "nav.store"}})
			if err != nil || grouped.Regions["nav"][1].ID != "nav.store" {
				t.Fatal(err, grouped)
			}
			clean, err := s.SelectStyle(ctx, "alice", "clean")
			if err != nil || slices.ContainsFunc(clean.Regions["nav"], func(c Component) bool { return c.ID == "nav.store" }) {
				t.Fatal("legacy grouping leaked", err, clean)
			}
		})
	}
}
