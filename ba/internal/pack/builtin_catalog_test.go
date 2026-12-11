package pack

import (
	"slices"
	"testing"
)

func TestBuiltinCatalog(t *testing.T) {
	s := styleStore(t, false)
	styles, err := s.ListStyles(t.Context(), "alice")
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, item := range styles.Items {
		if item.Source != "builtin" || item.Default != (item.Name == "full") {
			t.Fatal(item)
		}
		names = append(names, item.Name)
	}
	if !slices.Equal(names, []string{"clean", "full", "military", "win98", "zny"}) {
		t.Fatal("built-in styles:", names)
	}
	unit, err := s.UnitOverview(t.Context(), "alice")
	if err != nil {
		t.Fatal(err)
	}
	if len(unit.Miniapps) != 1 || unit.Miniapps[0].Name != "roundtable" || !unit.Miniapps[0].Builtin {
		t.Fatal("built-in miniapps:", unit.Miniapps)
	}
}

func TestProfileWithRetiredBuiltinReferences(t *testing.T) {
	ctx := t.Context()
	before := styleStore(t, false)
	addCaseDeskFixture(t, before)
	for _, name := range []string{"chat-only", "discussion-room"} {
		style := before.Styles["clean"]
		style.Manifest.Name = name
		before.Styles[name] = style
	}
	if _, err := before.SelectStyle(ctx, "alice", "chat-only"); err != nil {
		t.Fatal(err)
	}
	if _, err := before.SelectStyle(ctx, "carol", "clean"); err != nil {
		t.Fatal(err)
	}
	unit := []byte(`{
		"name":"unit","kind":"unit","title":"单位",
		"default_style":"discussion-room","styles":{"unavailable":["chat-only"]},
		"miniapps":[{"name":"case-desk","open":true},{"name":"roundtable","open":true}]
	}`)
	if err := before.SavePlatform(ctx, "unit", unit, nil); err != nil {
		t.Fatal(err)
	}

	initial, err := before.Profile(ctx, "bob")
	if err != nil || initial.Style.Name != "discussion-room" ||
		!slices.ContainsFunc(initial.Regions["nav"], func(c Component) bool { return c.Pack == "case-desk" }) {
		t.Fatal(initial.Style, initial.Regions["nav"], err)
	}

	after, err := New(before.DB, false, "../../..")
	if err != nil {
		t.Fatal(err)
	}
	for _, tt := range []struct{ user, style string }{
		{"alice", "full"},
		{"bob", "full"},
		{"carol", "clean"},
	} {
		t.Run(tt.user, func(t *testing.T) {
			profile, err := after.Profile(ctx, tt.user)
			if err != nil {
				t.Fatal(err)
			}
			if profile.Style.Name != tt.style {
				t.Fatal(profile.Style)
			}
			if len(profile.Miniapps) != 1 || profile.Miniapps[0].Name != "roundtable" {
				t.Fatal(profile.Miniapps)
			}
			for region, components := range profile.Regions {
				if slices.ContainsFunc(components, func(c Component) bool { return c.Pack == "case-desk" }) {
					t.Fatal("retired miniapp present in", region)
				}
			}
		})
	}
}
