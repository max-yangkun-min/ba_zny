package pack

import (
	"context"
	"fmt"
	"slices"
	"testing"
)

func addCaseDeskFixture(t *testing.T, s *Store) {
	t.Helper()
	raw, files, err := ImportDirectory("testdata/case-desk")
	if err != nil {
		t.Fatal(err)
	}
	m, err := Parse(raw, files, TrustBuiltin)
	if err != nil {
		t.Fatal(err)
	}
	s.Miniapps[m.Name] = Package{Manifest: m, Files: files, Source: "miniapp", Enabled: true, Digest: packageDigest(raw, mustJSON(files))}
}

func TestCaseDeskNavWithConnectorsHidden(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(fmt.Sprint(pg), func(t *testing.T) {
			s := styleStore(t, pg)
			addCaseDeskFixture(t, s)
			ctx := context.Background()
			config := `{"name":"unit","kind":"unit","version":"1","title":"单位","miniapps":[{"name":"case-desk","open":true}],"locks":{"hidden":["nav.connectors"]}}`
			if err := s.SavePlatform(ctx, "unit", []byte(config), nil); err != nil {
				t.Fatal(err)
			}
			profile, err := s.Profile(ctx, "alice")
			if err != nil {
				t.Fatal(err)
			}
			if len(profile.Warnings) != 0 {
				t.Fatal("case desk has warnings", profile)
			}
			nav := profile.Regions["nav"]
			if len(nav) == 0 || nav[len(nav)-1].ID != "case-desk.board" || nav[len(nav)-1].Pack != "case-desk" || nav[len(nav)-1].Entry != "ui/board.html" {
				t.Fatal("case desk page missing from effective navigation", nav)
			}
			if slices.ContainsFunc(nav, func(c Component) bool { return c.ID == "nav.connectors" }) {
				t.Fatal("style overrode administrator hide", nav)
			}
			// A reloaded profile must retain the selected skin.
			reloaded, err := s.Profile(ctx, "alice")
			if err != nil || reloaded.Version != profile.Version {
				t.Fatal("profile changed after reload", err, reloaded)
			}
		})
	}
}
