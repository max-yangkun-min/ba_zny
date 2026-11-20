package pack

import (
	"context"
	"fmt"
	"testing"
)

// The roundtable style ships the standalone roundtable pack as a built-in style,
// so selecting it must land on its own page, like the case desk.
func TestRoundtableStyleLandsOnItsBoard(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(fmt.Sprint(pg), func(t *testing.T) {
			s := styleStore(t, pg)
			ctx := context.Background()
			style, ok := s.Styles["roundtable"]
			if !ok {
				t.Fatal("roundtable style not loaded")
			}
			if len(style.Manifest.Collections) != 3 || len(style.Manifest.Triggers) != 1 {
				t.Fatal("roundtable style lost its data or trigger", style.Manifest.Collections, style.Manifest.Triggers)
			}
			profile, err := s.SelectStyle(ctx, "alice", "roundtable")
			if err != nil {
				t.Fatal(err)
			}
			if profile.Landing.Href != "/pack/roundtable/roundtable.board" || len(profile.Warnings) != 0 {
				t.Fatal("roundtable landing unavailable", profile.Landing, profile.Warnings)
			}
			nav := profile.Regions["nav"]
			if len(nav) == 0 || nav[0].ID != "roundtable.board" || nav[0].Pack != "roundtable" || nav[0].Entry != "ui/board.html" {
				t.Fatal("roundtable page missing from navigation", nav)
			}
			if len(profile.Agent.Persona) != 1 {
				t.Fatal("roundtable persona missing", profile.Agent.Persona)
			}
		})
	}
}
