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
