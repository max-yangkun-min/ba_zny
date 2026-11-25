package pack

import (
	"context"
	"encoding/json"
	"reflect"
	"slices"
	"testing"
)

func TestPersonalLayoutOnlyHidesAndRestoresCurrentStyle(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(map[bool]string{false: "sqlite", true: "postgres"}[pg], func(t *testing.T) {
			s := styleStore(t, pg)
			ctx := context.Background()
			before, err := s.Profile(ctx, "alice")
			if err != nil {
				t.Fatal(err)
			}
			for _, ops := range [][]Operation{
				{{Op: "add", Component: "nav.apps", Region: "nav"}},
				{{Op: "move", Target: "right.browser", Region: "right"}},
				{{Op: "hide", Target: "right.browser", Region: "right"}},
			} {
				if _, err = s.ApplyLayout(ctx, "alice", ops); err == nil {
					t.Fatalf("accepted invalid personal adjustment: %+v", ops)
				}
				after, _ := s.Profile(ctx, "alice")
				if after.Version != before.Version {
					t.Fatal("rejected operation changed version")
				}
			}
			var versions int
			s.DB.QueryRow("SELECT COUNT(*) FROM pack_version").Scan(&versions)
			if versions != 0 {
				t.Fatal("invalid operation wrote a version")
			}
			hidden, err := s.ApplyLayout(ctx, "alice", []Operation{{Op: "hide", Target: "right.browser"}})
			if err != nil || !slices.Contains(hidden.Hidden, "right.browser") {
				t.Fatal(err, hidden)
			}
			if !reflect.DeepEqual(hidden.Agent, before.Agent) {
				t.Fatal("hiding a view changed agent contributions")
			}
			var wire map[string]any
			raw, _ := json.Marshal(hidden)
			json.Unmarshal(raw, &wire)
			found := false
			for _, v := range wire["adjustments"].([]any) {
				item := v.(map[string]any)
				if item["id"] == "right.browser" {
					found = true
					if item["visible"] != false {
						t.Fatal(item)
					}
				}
				if item["id"] == "settings.style" {
					t.Fatal("unavailable or reserved adjustment", item)
				}
			}
			if !found {
				t.Fatal("hidden adjustment cannot be restored")
			}
			restored, err := s.ApplyLayout(ctx, "alice", []Operation{{Op: "show", Target: "right.browser"}})
			if err != nil || !slices.EqualFunc(restored.Regions["right"], before.Regions["right"], func(a, b Component) bool { return a.ID == b.ID }) {
				t.Fatal("restore changed original position", err, restored)
			}
			full, err := s.SelectStyle(ctx, "alice", "full")
			if err != nil {
				t.Fatal(err)
			}
			if !slices.ContainsFunc(full.Regions["right"], func(c Component) bool { return c.ID == "right.phone" }) {
				t.Fatal("full missing phone")
			}
		})
	}
}

func TestCleanAndFullLayouts(t *testing.T) {
	s := styleStore(t, false)
	ctx := context.Background()
	clean, err := s.Profile(ctx, "new-user")
	if err != nil {
		t.Fatal(err)
	}
	ids := func(cs []Component) []string {
		out := []string{}
		for _, c := range cs {
			out = append(out, c.ID)
		}
		return out
	}
	if !slices.Equal(ids(clean.Regions["nav"]), []string{"nav.connectors", "nav.skills", "nav.knowledge"}) {
		t.Fatal(clean.Regions["nav"])
	}
	if !slices.Equal(ids(clean.Regions["settings"]), []string{"settings.style", "settings.profile", "settings.notify", "settings.models"}) || len(clean.Regions["settings.advanced"]) != 4 {
		t.Fatal(clean.Regions)
	}
	if !slices.Equal(ids(clean.Regions["composer.more"]), []string{"composer.model", "composer.mode", "composer.workspace"}) || len(clean.Regions["sidebar.badges"]) != 0 {
		t.Fatal(clean.Regions)
	}
	if !slices.Equal(clean.Hidden, []string{"nav.apps", "nav.factory", "nav.group-chat", "nav.store", "right.outline", "right.phone", "sidebar.version"}) || len(clean.Warnings) != 0 {
		t.Fatal("clean differs from the design", clean.Hidden, clean.Warnings)
	}
	if !slices.Equal(ids(clean.Regions["composer"]), []string{"composer.upload", "composer.reference", "composer.voice", "composer.send"}) {
		t.Fatal(clean.Regions["composer"])
	}
	full, err := s.SelectStyle(ctx, "new-user", "full")
	if err != nil || len(full.Regions["settings"]) != 6 || len(full.Regions["settings.advanced"]) != 2 || len(full.Regions["composer.more"]) != 0 || len(full.Hidden) != 0 {
		t.Fatal(err, full)
	}
}

func TestRestoreDefaultsIsScopedAndResetReturnsClean(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(map[bool]string{false: "sqlite", true: "postgres"}[pg], func(t *testing.T) {
			s := styleStore(t, pg)
			ctx := context.Background()
			if _, err := s.ApplyLayout(ctx, "alice", []Operation{{Op: "hide", Target: "right.browser"}}); err != nil {
				t.Fatal(err)
			}
			if _, err := s.SelectStyle(ctx, "alice", "full"); err != nil {
				t.Fatal(err)
			}
			if _, err := s.SaveFixture(ctx, "alice", []byte(`{"name":"extension","version":"1","title":"扩展","layout":[{"op":"hide","target":"nav.skills"}]}`), nil); err != nil {
				t.Fatal(err)
			}
			if _, err := s.ApplyLayout(ctx, "alice", []Operation{{Op: "hide", Target: "right.browser"}}); err != nil {
				t.Fatal(err)
			}
			restored, err := s.RestoreLayout(ctx, "alice")
			if err != nil || restored.Style.Name != "full" || slices.Contains(restored.Hidden, "right.browser") || !slices.Contains(restored.Hidden, "nav.skills") {
				t.Fatal("restore reset style or extension", err, restored)
			}
			clean, err := s.SelectStyle(ctx, "alice", "clean")
			if err != nil || !slices.Contains(clean.Hidden, "right.browser") {
				t.Fatal("restore changed another style", err, clean)
			}
			if _, err = s.SelectStyle(ctx, "alice", "full"); err != nil {
				t.Fatal(err)
			}
			reset, err := s.Reset(ctx, "alice")
			if err != nil || reset.Style.Name != "clean" || slices.Contains(reset.Hidden, "right.browser") || slices.Contains(reset.Hidden, "nav.skills") {
				t.Fatal("escape left personal changes or extension", err, reset)
			}
			if _, err = s.SelectStyle(ctx, "alice", "full"); err != nil {
				t.Fatal(err)
			}
			full, err := s.Profile(ctx, "alice")
			if err != nil || len(full.Hidden) != 0 {
				t.Fatal("escape revived old changes", err, full)
			}
		})
	}
}

func TestChatOnlyLayout(t *testing.T) {
	s := styleStore(t, false)
	p, err := s.SelectStyle(context.Background(), "alice", "chat-only")
	if err != nil || len(p.Regions["nav"]) != 0 || len(p.Regions["right"]) != 1 || p.Regions["right"][0].ID != "right.files" || p.Appearance.Detail != "lite" || len(p.Warnings) != 0 {
		t.Fatal(err, p)
	}
}

func TestEscapeKeepsOtherPersonalLayouts(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(map[bool]string{false: "sqlite", true: "postgres"}[pg], func(t *testing.T) {
			s := styleStore(t, pg)
			ctx := context.Background()
			if _, err := s.SelectStyle(ctx, "alice", "full"); err != nil {
				t.Fatal(err)
			}
			if _, err := s.ApplyLayout(ctx, "alice", []Operation{{Op: "hide", Target: "right.browser"}}); err != nil {
				t.Fatal(err)
			}
			if _, err := s.SelectStyle(ctx, "alice", "clean"); err != nil {
				t.Fatal(err)
			}
			if _, err := s.ApplyLayout(ctx, "alice", []Operation{{Op: "hide", Target: "right.files"}}); err != nil {
				t.Fatal(err)
			}
			if _, err := s.SaveFixture(ctx, "alice", []byte(`{"name":"extension","version":"1","title":"扩展","layout":[{"op":"hide","target":"nav.skills"}]}`), nil); err != nil {
				t.Fatal(err)
			}
			reset, err := s.Reset(ctx, "alice")
			if err != nil || reset.Style.Name != "clean" || slices.Contains(reset.Hidden, "right.files") || slices.Contains(reset.Hidden, "nav.skills") {
				t.Fatal(err, reset)
			}
			full, err := s.SelectStyle(ctx, "alice", "full")
			if err != nil || !slices.Contains(full.Hidden, "right.browser") {
				t.Fatal("escape lost full changes", err, full)
			}
		})
	}
}

func TestAppearanceStylesMatchCleanLayout(t *testing.T) {
	s := styleStore(t, false)
	clean, err := s.Profile(context.Background(), "alice")
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"military", "win98"} {
		t.Run(name, func(t *testing.T) {
			profile, err := s.SelectStyle(context.Background(), "alice", name)
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(s.Styles["clean"].Manifest.Layout, s.Styles[name].Manifest.Layout) || !reflect.DeepEqual(clean.Regions, profile.Regions) || !reflect.DeepEqual(clean.Agent, profile.Agent) || profile.Appearance.Theme != name || profile.Appearance.Detail != "normal" || len(profile.Warnings) != 0 {
				t.Fatal("appearance differs from clean layout", profile)
			}
		})
	}
}

func extensionSurvivesMissingAnchor(t *testing.T, s *Store, op string) {
	ctx := context.Background()
	raw := `{"name":"room","version":"1","title":"Room","components":[{"id":"room.board","title":"Room","kind":"iframe","entry":"page.html","regions":["nav"]}],"layout":[{` + op + `:"room.board","region":"nav","after":"nav.apps"}]}`
	full, err := s.SaveFixture(ctx, "alice", []byte(raw), map[string]string{"page.html": "<p>x</p>"})
	at := slices.IndexFunc(full.Regions["nav"], func(c Component) bool { return c.ID == "room.board" })
	if err != nil || at < 1 || full.Regions["nav"][at-1].ID != "nav.apps" {
		t.Fatal("anchor not honoured", err, full.Regions["nav"])
	}
	clean, err := s.SelectStyle(ctx, "alice", "clean")
	nav := clean.Regions["nav"]
	if err != nil || len(nav) == 0 || nav[len(nav)-1].ID != "room.board" {
		t.Fatal("page lost when anchor hidden", err, nav)
	}
}

func TestMiniappRightPageAndPersonalChoice(t *testing.T) {
	for _, mode := range []string{"sqlite", "postgres"} {
		t.Run(mode, func(t *testing.T) {
			store := styleStore(t, mode == "postgres")
			ctx := context.Background()
			raw := []byte(`{"name":"right-app","kind":"miniapp","title":"工作台","version":"1","components":[{"id":"right-app.board","kind":"iframe","entry":"board.html","title":"工作台","regions":["right"]}],"layout":[{"op":"hide","target":"right.files"}]}`)
			if err := store.SavePlatform(ctx, "miniapp", raw, map[string]string{"board.html": "<h1>工作台</h1>"}); err != nil {
				t.Fatal(err)
			}
			if err := store.SavePlatform(ctx, "unit", []byte(`{"name":"unit","kind":"unit","title":"单位","miniapps":[{"name":"right-app","open":true}]}`), nil); err != nil {
				t.Fatal(err)
			}
			visible := func(p Profile, id string) bool {
				return slices.ContainsFunc(p.Regions["right"], func(c Component) bool { return c.ID == id })
			}
			initial, err := store.Profile(ctx, "alice")
			if err != nil || !visible(initial, "right-app.board") || !visible(initial, "right.files") {
				t.Fatal(initial.Regions["right"], err)
			}
			hidden, err := store.SetMiniappHidden(ctx, "alice", "right-app", true)
			if err != nil || visible(hidden, "right-app.board") || len(hidden.Miniapps) != 1 || !hidden.Miniapps[0].HiddenByMe {
				t.Fatal(hidden.Miniapps, err)
			}
			other, err := store.Profile(ctx, "bob")
			if err != nil || !visible(other, "right-app.board") {
				t.Fatal(other.Miniapps, err)
			}
			restored, err := store.SetMiniappHidden(ctx, "alice", "right-app", false)
			if err != nil || !reflect.DeepEqual(restored.Regions["right"], initial.Regions["right"]) {
				t.Fatal(err, restored.Regions["right"])
			}
		})
	}
}
