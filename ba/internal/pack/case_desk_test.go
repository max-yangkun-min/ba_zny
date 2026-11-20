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
			config := `{"tabs":[{"id":"connectors","visible":false}]}`
			if _, err := s.DB.ExecContext(ctx, `INSERT INTO user_preferences(user_id,"key",value) VALUES ('__platform__','nav.runtime_config',`+s.bind(1)+`)`, config); err != nil {
				t.Fatal(err)
			}
			profile, err := s.SelectStyle(ctx, "alice", "case-desk")
			if err != nil {
				t.Fatal(err)
			}
			if profile.Landing.Href != "/pack/case-desk/case-desk.board" || len(profile.Warnings) != 0 {
				t.Fatal("case desk landing unavailable", profile)
			}
			nav := profile.Regions["nav"]
			if len(nav) == 0 || nav[0].ID != "case-desk.board" || nav[0].Pack != "case-desk" || nav[0].Entry != "ui/board.html" {
				t.Fatal("landing page missing from effective navigation", nav)
			}
			if slices.ContainsFunc(nav, func(c Component) bool { return c.ID == "nav.connectors" }) {
				t.Fatal("style overrode administrator hide", nav)
			}
			// A later profile load must keep the selected landing available too.
			reloaded, err := s.Profile(ctx, "alice")
			if err != nil || reloaded.Version != profile.Version || reloaded.Landing != profile.Landing {
				t.Fatal("landing changed after profile reload", err, reloaded)
			}
		})
	}
}
