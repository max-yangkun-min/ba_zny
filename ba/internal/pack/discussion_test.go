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
			config := `{"tabs":[{"id":"portal","name":"单位门户","url":"https://portal.example"},{"id":"knowledge","visible":true},{"id":"connectors","visible":true}]}`
			if _, err := s.DB.ExecContext(ctx, `INSERT INTO user_preferences(user_id,"key",value) VALUES ('__platform__','nav.runtime_config',`+s.bind(1)+`)`, config); err != nil {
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
			if p.Landing.Href != "/group-chat" || p.Regions["nav"][0].ID != "nav.group-chat" || len(p.Warnings) != 0 {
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
			// Existing selection stays stored while the unavailable landing returns home.
			config = `{"tabs":[{"id":"group-chat","visible":false}]}`
			if _, err = s.DB.ExecContext(ctx, `UPDATE user_preferences SET value=`+s.bind(1)+` WHERE user_id='__platform__' AND "key"='nav.runtime_config'`, config); err != nil {
				t.Fatal(err)
			}
			p, err = s.Profile(ctx, "alice")
			if err != nil || p.Style.Name != "discussion-room" || p.Landing.Href != "/chat" {
				t.Fatal(p, err)
			}
			if slices.ContainsFunc(p.Regions["nav"], func(c Component) bool { return c.ID == "nav.group-chat" }) {
				t.Fatal("style overrode administrator hide")
			}
			styles, err := s.ListStyles(ctx, "alice")
			if err != nil {
				t.Fatal(err)
			}
			for _, style := range styles {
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
			if _, err = s.DB.Exec(`DELETE FROM user_preferences WHERE user_id='__platform__'`); err != nil {
				t.Fatal(err)
			}
			if p, err = s.SelectStyle(ctx, "alice", "discussion-room"); err != nil || p.Landing.Href != "/group-chat" {
				t.Fatal(p, err)
			}
		})
	}
}

// This effective-navigation contract is also consumed by the Web renderer test.
func TestFullStyleKeepsDefaultHiddenDiscussion(t *testing.T) {
	var scenarios []struct {
		Name       string            `json:"name"`
		Tabs       []json.RawMessage `json:"tabs"`
		Full       []string          `json:"full"`
		Discussion []string          `json:"discussion"`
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
				if len(scenario.Tabs) > 0 {
					config, _ := json.Marshal(map[string]any{"tabs": scenario.Tabs})
					if _, err := s.DB.ExecContext(ctx, `INSERT INTO user_preferences(user_id,"key",value) VALUES ('__platform__','nav.runtime_config',`+s.bind(1)+`)`, string(config)); err != nil {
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
