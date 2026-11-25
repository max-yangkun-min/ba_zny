package pack

import (
	"context"
	"fmt"
	"testing"
)

func TestOpenRoundtableAddsItsBoard(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(fmt.Sprint(pg), func(t *testing.T) {
			s := styleStore(t, pg)
			ctx := context.Background()
			style, ok := s.Miniapps["roundtable"]
			if !ok {
				t.Fatal("roundtable style not loaded")
			}
			if len(style.Manifest.Collections) != 3 || len(style.Manifest.Triggers) != 1 {
				t.Fatal("roundtable style lost its data or trigger", style.Manifest.Collections, style.Manifest.Triggers)
			}
			if err := s.SavePlatform(ctx, "unit", []byte(`{"name":"unit","kind":"unit","title":"单位","miniapps":[{"name":"roundtable","open":true}]}`), nil); err != nil {
				t.Fatal(err)
			}
			profile, err := s.Profile(ctx, "alice")
			if err != nil {
				t.Fatal(err)
			}
			if len(profile.Warnings) != 0 {
				t.Fatal("roundtable has warnings", profile.Warnings)
			}
			nav := profile.Regions["nav"]
			if len(nav) == 0 || nav[len(nav)-1].ID != "roundtable.board" || nav[len(nav)-1].Pack != "roundtable" || nav[len(nav)-1].Entry != "ui/board.html" {
				t.Fatal("roundtable page missing from navigation", nav)
			}
			if len(profile.Agent.Persona) != 0 {
				t.Fatal("roundtable persona leaked into the UI profile", profile.Agent.Persona)
			}
		})
	}
}
