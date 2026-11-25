package pack

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"
)

func TestDiscussionRoomStyleAndAdministratorHide(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(fmt.Sprint(pg), func(t *testing.T) {
			s := styleStore(t, pg)
			ctx := context.Background()
			// Administrator links may precede every builtin; discussion still pins first.
			config := `{"name":"unit","kind":"unit","version":"1","title":"单位","components":[{"id":"unit.portal","kind":"link","title":"单位门户","url":"https://portal.example","regions":["nav"]}],"layout":[{"op":"add","region":"nav","component":"unit.portal","first":true}]}`
			if err := s.SavePlatform(ctx, "unit", []byte(config), nil); err != nil {
				t.Fatal(err)
			}
			clean, err := s.Profile(ctx, "alice")
			if err != nil {
				t.Fatal(err)
			}
			p, err := s.SelectStyle(ctx, "alice", "discussion-room")
			if err != nil {
				t.Fatal(err)
			}
			if p.Regions["nav"][0].ID != "nav.group-chat" || len(p.Warnings) != 0 {
				t.Fatal(p, err)
			}
			for _, region := range []string{"right", "settings", "settings.advanced", "composer", "composer.more", "sidebar.badges"} {
				if fmt.Sprint(p.Regions[region]) != fmt.Sprint(clean.Regions[region]) {
					t.Fatal("discussion changed clean region", region)
				}
			}
			other, err := s.Profile(ctx, "bob")
			if err != nil || other.Style.Name != "clean" {
				t.Fatal(other, err)
			}
			// Existing selection stays stored while the unit hides its navigation entry.
			config = `{"name":"unit","kind":"unit","version":"2","title":"单位","locks":{"hidden":["nav.group-chat"]}}`
			if err = s.SavePlatform(ctx, "unit", []byte(config), nil); err != nil {
				t.Fatal(err)
			}
			p, err = s.Profile(ctx, "alice")
			if err != nil || p.Style.Name != "discussion-room" {
				t.Fatal(p, err)
			}
			if slices.ContainsFunc(p.Regions["nav"], func(c Component) bool { return c.ID == "nav.group-chat" }) {
				t.Fatal("style overrode administrator hide")
			}
			styles, err := s.ListStyles(ctx, "alice")
			if err != nil {
				t.Fatal(err)
			}
			for _, style := range styles.Items {
				if style.Name == "discussion-room" && !strings.Contains(style.UnavailableReason, "本单位") {
					t.Fatal(style)
				}
			}
			if _, err = s.SelectStyle(ctx, "bob", "discussion-room"); err == nil {
				t.Fatal("unavailable style selected")
			}
			// Hidden navigation remains a display policy: no room or session is deleted.
			if _, err = s.SelectStyle(ctx, "alice", "clean"); err != nil {
				t.Fatal(err)
			}
			if _, err = s.SetUnitPaused(ctx, true); err != nil {
				t.Fatal(err)
			}
			if p, err = s.SelectStyle(ctx, "alice", "discussion-room"); err != nil || p.Regions["nav"][0].ID != "nav.group-chat" {
				t.Fatal(p, err)
			}
		})
	}
}

// This effective-navigation contract is also consumed by the Web renderer test.
func TestFullStyleKeepsDefaultHiddenDiscussion(t *testing.T) {
	var scenarios []struct {
		Name       string      `json:"name"`
		Layout     []Operation `json:"layout"`
		Full       []string    `json:"full"`
		Discussion []string    `json:"discussion"`
	}
	raw, err := os.ReadFile("testdata/style-navigation.json")
	if err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(raw, &scenarios); err != nil {
		t.Fatal(err)
	}
	for _, pg := range []bool{false, true} {
		for _, scenario := range scenarios {
			t.Run(fmt.Sprintf("pg=%v/%s", pg, scenario.Name), func(t *testing.T) {
				s := styleStore(t, pg)
				ctx := context.Background()
				if len(scenario.Layout) > 0 {
					config, _ := json.Marshal(Manifest{Name: UnitName, Kind: "unit", Version: "1", Title: "单位", Layout: scenario.Layout})
					if err := s.SavePlatform(ctx, "unit", config, nil); err != nil {
						t.Fatal(err)
					}
				}
				for _, style := range []struct {
					name string
					want []string
				}{{"full", scenario.Full}, {"discussion-room", scenario.Discussion}} {
					profile, err := s.SelectStyle(ctx, "u", style.name)
					if err != nil {
						t.Fatal(err)
					}
					ids := []string{}
					for _, c := range profile.Regions["nav"] {
						ids = append(ids, c.ID)
					}
					if !reflect.DeepEqual(ids, style.want) {
						t.Fatalf("%s effective navigation: got %v, want %v", style.name, ids, style.want)
					}
				}
			})
		}
	}
}
