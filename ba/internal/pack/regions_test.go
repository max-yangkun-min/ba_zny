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
	if len(p.Regions["settings"]) != 6 || len(p.Regions["settings.advanced"]) != 2 || len(p.Regions["composer"]) != 5 || len(p.Regions["sidebar.badges"]) != 1 {
		t.Fatal(p.Regions)
	}
	m := Manifest{Name: "arrange", Version: "1", Title: "界面", Layout: []Operation{{Op: "move", Target: "settings.runtime", Region: "settings.advanced"}, {Op: "move", Target: "composer.model", Region: "composer.more"}, {Op: "hide", Target: "sidebar.version"}, {Op: "hide", Target: "settings.style"}, {Op: "hide", Target: "composer.send"}}}
	p = Resolve(base, []Package{{Manifest: m, Enabled: true, Source: "user"}})
	if len(p.Regions["settings.advanced"]) != 3 || !slices.ContainsFunc(p.Regions["settings.advanced"], func(c Component) bool { return c.ID == "settings.runtime" }) || len(p.Regions["composer.more"]) != 0 {
		t.Fatal(p)
	}
	if !slices.Contains(p.Hidden, "sidebar.version") || slices.Contains(p.Hidden, "settings.style") || slices.Contains(p.Hidden, "composer.send") || len(p.Warnings) != 3 {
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

func TestComposerLayout(t *testing.T) {
	base := original(t)
	p := Resolve(base, nil)
	menu := []string{"composer.files", "composer.mode", "composer.skills", "composer.connectors", "composer.devices"}
	for region, want := range map[string][]string{
		"composer":         menu,
		"composer.toolbar": {"composer.model", "composer.voice", "composer.send"},
		"composer.more":    {},
		"home":             {"home.suggestions", "composer.workspace"},
	} {
		if !slices.Equal(composerTestIDs(p.Regions[region]), want) {
			t.Fatalf("%s: %v", region, p.Regions[region])
		}
	}

	p = Resolve(base, []Package{{Source: "user", Enabled: true, Manifest: Manifest{Name: "arrange", Layout: []Operation{
		{Op: "move", Target: "composer.skills", Region: "composer", First: true},
		{Op: "move", Target: "composer.model", Region: "composer.more"},
		{Op: "hide", Target: "composer.upload"},
		{Op: "hide", Target: "composer.connectors", Region: "composer.connectors"},
	}}}})
	want := []string{"composer.skills", "composer.files", "composer.mode", "composer.connectors", "composer.devices"}
	if !slices.Equal(composerTestIDs(p.Regions["composer"]), want) || len(p.Warnings) != 3 {
		t.Fatal(p.Regions, p.Warnings)
	}
}

func composerTestIDs(cs []Component) []string {
	out := make([]string, 0, len(cs))
	for _, c := range cs {
		out = append(out, c.ID)
	}
	return out
}
