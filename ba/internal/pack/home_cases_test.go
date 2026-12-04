package pack

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"testing"
)

func TestRemoveHomeCaseCommitsCatalogAndPausedUnitTogether(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(map[bool]string{false: "sqlite", true: "postgres"}[pg], func(t *testing.T) {
			s := styleStore(t, pg)
			ctx := context.Background()
			home := json.RawMessage(`{"content":"skills","featured_skills":["org/skill"],"cases":["one","two"]}`)
			if err := s.PatchUnit(ctx, "0", map[string]json.RawMessage{"home": home}); err != nil {
				t.Fatal(err)
			}
			if _, err := s.SetUnitPaused(ctx, true); err != nil {
				t.Fatal(err)
			}
			stale := "stale"
			if changed, err := s.RemoveHomeCase(ctx, "one", &stale, "{}"); changed || !errors.Is(err, ErrConflict) {
				t.Fatalf("stale write changed=%v err=%v", changed, err)
			}
			first := `{"cases":[{"id":"two"}],"home":["two"]}`
			if changed, err := s.RemoveHomeCase(ctx, "one", nil, first); !changed || err != nil {
				t.Fatalf("removal changed=%v err=%v", changed, err)
			}
			unit, err := s.UnitOverview(ctx, "owner")
			if err != nil || !unit.Paused || unit.Settings.Home == nil ||
				unit.Settings.Home.Content != "skills" || !slices.Equal(unit.Settings.Home.Cases, []string{"two"}) ||
				!slices.Equal(unit.Settings.Home.FeaturedSkills, []string{"org/skill"}) {
				t.Fatalf("unit %+v, error %v", unit, err)
			}
			final := `{"cases":[],"home":[]}`
			if changed, err := s.RemoveHomeCase(ctx, "two", &first, final); !changed || err != nil {
				t.Fatalf("removal changed=%v err=%v", changed, err)
			}
			var catalog string
			if err := s.DB.QueryRow("SELECT value FROM user_preferences WHERE user_id="+s.bind(1)+" AND key="+s.bind(2),
				PlatformUser, caseLibraryPreference).Scan(&catalog); err != nil || catalog != final {
				t.Fatalf("catalog %q, error %v", catalog, err)
			}
		})
	}
}
