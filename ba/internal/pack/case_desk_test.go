package pack

import (
	"context"
	"fmt"
	"slices"
	"testing"
)

func TestCaseDeskLandingWithConnectorsHidden(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(fmt.Sprint(pg), func(t *testing.T) {
			s := styleStore(t, pg)
			ctx := context.Background()
			config := `{"name":"unit","kind":"unit","version":"1","title":"单位","locks":{"hidden":["nav.connectors"]}}`
			if err := s.SavePlatform(ctx, "unit", []byte(config), nil); err != nil {
				t.Fatal(err)
			}
			profile, err := s.SelectStyle(ctx, "alice", "case-desk")
			if err != nil {
				t.Fatal(err)
			}
			if len(profile.Warnings) != 0 {
				t.Fatal("case desk has warnings", profile)
			}
			nav := profile.Regions["nav"]
			if len(nav) == 0 || nav[0].ID != "case-desk.board" || nav[0].Pack != "case-desk" || nav[0].Entry != "ui/board.html" {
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
