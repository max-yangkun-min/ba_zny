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
				{{Op: "show", Target: "nav.apps"}},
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
				if item["id"] == "nav.apps" || item["id"] == "settings.style" {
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
			// Generic user-package writes cannot bypass the personal operation restriction.
			if _, err = s.Save(ctx, "alice", "user", []byte(`{"name":"bypass","version":"1","title":"Bypass","layout":[{"op":"move","target":"right.browser","region":"right"}]}`), nil); err == nil {
				t.Fatal("generic save bypassed restriction")
			}
		})
	}
}

func TestHiddenStyleLandingReturnsHome(t *testing.T) {
	for _, pg := range []bool{false, true} {
		for _, style := range []struct {
			name, component, href string
		}{
			{"case-desk", "case-desk.board", "/pack/case-desk/case-desk.board"},
			{"discussion-room", "nav.group-chat", "/group-chat"},
		} {
			t.Run(map[bool]string{false: "sqlite", true: "postgres"}[pg]+"/"+style.name, func(t *testing.T) {
				s := styleStore(t, pg)
				ctx := context.Background()
				selected, err := s.SelectStyle(ctx, "alice", style.name)
				if err != nil || selected.Landing != (Landing{style.component, style.href}) {
					t.Fatal("visible landing unavailable", err, selected.Landing)
				}
				hidden, err := s.ApplyLayout(ctx, "alice", []Operation{{Op: "hide", Target: style.component}})
				if err != nil {
					t.Fatal("landing cannot be hidden", err)
				}
				if hidden.Landing != (Landing{Href: "/chat"}) || !slices.Contains(hidden.Hidden, style.component) || slices.ContainsFunc(hidden.Regions["nav"], func(c Component) bool { return c.ID == style.component }) {
					t.Fatal("hidden landing did not return home", hidden.Landing, hidden.Hidden)
				}
				reloaded, err := s.Profile(ctx, "alice")
				if err != nil || reloaded.Landing != hidden.Landing || reloaded.Version != hidden.Version {
					t.Fatal("reloaded profile revived hidden landing", err, reloaded.Landing)
				}
				restored, err := s.ApplyLayout(ctx, "alice", []Operation{{Op: "show", Target: style.component}})
				if err != nil || restored.Landing != selected.Landing || !slices.ContainsFunc(restored.Regions["nav"], func(c Component) bool { return c.ID == style.component }) {
					t.Fatal("restored navigation did not restore landing", err, restored.Landing)
				}
			})
		}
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
	if !slices.Equal(clean.Hidden, []string{"nav.apps", "nav.factory", "nav.group-chat", "nav.store", "right.outline", "right.phone", "sidebar.version", "sidebar.visits"}) || len(clean.Warnings) != 0 {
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
			if _, err := s.Save(ctx, "alice", "fixture", []byte(`{"name":"extension","version":"1","title":"扩展","layout":[{"op":"hide","target":"nav.skills"}]}`), nil); err != nil {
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
			if _, err := s.Save(ctx, "alice", "fixture", []byte(`{"name":"extension","version":"1","title":"扩展","layout":[{"op":"hide","target":"nav.skills"}]}`), nil); err != nil {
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
			if _, err := s.Save(ctx, "bob", "user", []byte(`{"name":"my-layout","version":"old","title":"旧布局","layout":[{"op":"hide","target":"right.files"}]}`), nil); err != nil {
				t.Fatal(err)
			}
			if _, err = s.Reset(ctx, "bob"); err != nil {
				t.Fatal(err)
			}
			legacy, err := s.SelectStyle(ctx, "bob", "full")
			if err != nil || !slices.Contains(legacy.Hidden, "right.files") {
				t.Fatal("escape lost legacy full changes", err, legacy)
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

func TestExtensionPlacesOwnNavigationPage(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(map[bool]string{false: "sqlite", true: "postgres"}[pg], func(t *testing.T) {
			s := styleStore(t, pg)
			ctx := context.Background()
			files := map[string]string{"ui/board.html": "<p>room</p>"}
			for _, layout := range []string{
				`[{"op":"add","region":"nav","component":"room.board"},{"op":"move","target":"right.browser","region":"right"}]`,
				`[{"op":"add","region":"right","component":"room.board"}]`,
				`[{"op":"add","region":"nav","component":"other.board"}]`,
			} {
				raw := `{"name":"room","version":"1","title":"Room","components":[{"id":"room.board","title":"Room","kind":"iframe","entry":"ui/board.html","regions":["nav"]}],"layout":` + layout + `}`
				if _, err := s.Save(ctx, "alice", "user", []byte(raw), files); err == nil {
					t.Fatal("extension changed a page it does not own", layout)
				}
			}
			raw := `{"name":"room","version":"1","title":"Room","components":[{"id":"room.board","title":"Room","kind":"iframe","entry":"ui/board.html","regions":["nav"]}],"layout":[{"op":"add","region":"nav","component":"room.board","first":true}]}`
			p, err := s.Save(ctx, "alice", "user", []byte(raw), files)
			if err != nil {
				t.Fatal(err)
			}
			nav := slices.IndexFunc(p.Regions["nav"], func(c Component) bool { return c.ID == "room.board" })
			if nav != 0 || !slices.ContainsFunc(p.Adjustments, func(a Adjustment) bool { return a.ID == "room.board" && a.Visible }) {
				t.Fatal("extension page not reachable or not adjustable", p.Regions["nav"], p.Adjustments)
			}
			hidden, err := s.ApplyLayout(ctx, "alice", []Operation{{Op: "hide", Target: "room.board"}})
			if err != nil || slices.ContainsFunc(hidden.Regions["nav"], func(c Component) bool { return c.ID == "room.board" }) {
				t.Fatal("personal layer cannot hide extension page", err)
			}
			restored, err := s.ApplyLayout(ctx, "alice", []Operation{{Op: "show", Target: "room.board"}})
			if err != nil || slices.IndexFunc(restored.Regions["nav"], func(c Component) bool { return c.ID == "room.board" }) != nav {
				t.Fatal("restore moved extension page", err)
			}
			// The page follows the user across styles.
			full, err := s.SelectStyle(ctx, "alice", "full")
			if err != nil || !slices.ContainsFunc(full.Regions["nav"], func(c Component) bool { return c.ID == "room.board" }) {
				t.Fatal("extension page lost after style change", err)
			}
		})
	}
}

func TestExtensionCannotBorrowPersonalOrStyleNames(t *testing.T) {
	s := styleStore(t, false)
	ctx := context.Background()
	files := map[string]string{"page.html": "<p>x</p>"}
	for _, raw := range []string{
		`{"name":"my-layout.clean","version":"1","title":"x","components":[{"id":"my-layout.clean.page","title":"x","kind":"iframe","entry":"page.html","regions":["nav"]}],"layout":[{"op":"add","component":"my-layout.clean.page","region":"nav"}]}`,
		`{"name":"case-desk","version":"r1","title":"x","components":[{"id":"case-desk.board","title":"x","kind":"iframe","entry":"page.html","regions":["nav"]}],"layout":[{"op":"move","target":"case-desk.board","region":"nav","after":"nav.skills"}]}`,
	} {
		if _, err := s.Save(ctx, "alice", "user", []byte(raw), files); err == nil {
			t.Fatal("accepted borrowed name", raw)
		}
	}
}

func TestExtensionPageSurvivesMissingAnchor(t *testing.T) {
	ctx := context.Background()
	for _, op := range []string{`"op":"add","component"`, `"op":"move","target"`} {
		t.Run(op[6:9], func(t *testing.T) {
			s := styleStore(t, false)
			if _, err := s.SelectStyle(ctx, "alice", "full"); err != nil {
				t.Fatal(err)
			}
			extensionSurvivesMissingAnchor(t, s, op)
		})
	}
}

func extensionSurvivesMissingAnchor(t *testing.T, s *Store, op string) {
	ctx := context.Background()
	raw := `{"name":"room","version":"1","title":"Room","components":[{"id":"room.board","title":"Room","kind":"iframe","entry":"page.html","regions":["nav"]}],"layout":[{` + op + `:"room.board","region":"nav","after":"nav.apps"}]}`
	full, err := s.Save(ctx, "alice", "user", []byte(raw), map[string]string{"page.html": "<p>x</p>"})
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
