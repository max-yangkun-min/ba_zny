package pack

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"testing"
)

func TestUnitDefaultLockAndLibraryLifecycle(t *testing.T) {
	for _, mode := range []string{"sqlite", "postgres"} {
		t.Run(mode, func(t *testing.T) {
			ctx := context.Background()
			s := styleStore(t, mode == "postgres")
			assertStyle := func(user, want string, locked bool) {
				t.Helper()
				p, err := s.Profile(ctx, user)
				if err != nil || p.Style.Name != want || p.StyleLocked != locked {
					t.Fatalf("%s: style=%q locked=%v err=%v", user, p.Style.Name, p.StyleLocked, err)
				}
			}
			if _, err := s.SelectStyle(ctx, "alice", "full"); err != nil {
				t.Fatal(err)
			}
			requireUnit := func() {
				t.Helper()
				unit := `{"name":"unit","kind":"unit","version":"1","title":"单位","default_style":"case-desk"}`
				if err := s.SavePlatform(ctx, "unit", []byte(unit), nil); err != nil {
					t.Fatal(err)
				}
			}
			requireUnit()
			assertStyle("alice", "full", false)
			assertStyle("bob", "case-desk", false)

			lib := `{"name":"desk-x","kind":"style","version":"1","title":"X","landing":"desk-x.page","preview":"assets/preview.svg","appearance":{"theme":"win98","detail":"lite"},"persona":"persona.md","components":[{"id":"desk-x.page","title":"X","kind":"iframe","entry":"page.html","regions":["nav"]}],"layout":[{"op":"add","component":"desk-x.page","region":"nav"}]}`
			files := map[string]string{"persona.md": "角色", "page.html": "<h1>X</h1>", "assets/preview.svg": "x"}
			if err := s.SavePlatform(ctx, "style", []byte(lib), files); err != nil {
				t.Fatal(err)
			}
			if err := s.SavePlatform(ctx, "style", []byte(`{"name":"full","kind":"style","version":"1","title":"同名"}`), nil); err == nil {
				t.Fatal("overwrote built-in style")
			}
			list, err := s.ListStyles(ctx, "bob")
			if err != nil || !slices.ContainsFunc(list.Items, func(item StyleSummary) bool {
				return item.Name == "desk-x" && item.Preview == "/api/styles/desk-x/files/assets/preview.svg?v=1"
			}) {
				t.Fatal(err, list)
			}
			if data, err := s.StyleFile(ctx, "desk-x", "assets/preview.svg"); err != nil || data != "x" {
				t.Fatal(err, data)
			}
			p, err := s.SelectStyle(ctx, "bob", "desk-x")
			if err != nil || len(p.Agent.Persona) != 0 || p.Appearance.Theme != "win98" {
				t.Fatal(err, p)
			}
			if err := s.PatchUnit(ctx, "1", map[string]json.RawMessage{"styles": json.RawMessage(`{"unavailable":["desk-x"]}`)}); err != nil {
				t.Fatal(err)
			}
			assertStyle("bob", "case-desk", false)
			if _, err := s.SelectStyle(ctx, "alice", "desk-x"); !errors.Is(err, ErrNotFound) {
				t.Fatal(err)
			}
			if err := s.PatchUnit(ctx, "2", map[string]json.RawMessage{"styles": json.RawMessage(`{"unavailable":[]}`)}); err != nil {
				t.Fatal(err)
			}
			assertStyle("bob", "desk-x", false)

			if err := s.PatchUnit(ctx, "3", map[string]json.RawMessage{"locks": json.RawMessage(`{"style":true}`)}); err != nil {
				t.Fatal(err)
			}
			assertStyle("alice", "case-desk", true)
			assertStyle("bob", "case-desk", true)
			list, err = s.ListStyles(ctx, "alice")
			if err != nil || !list.Locked || len(list.Items) != 1 || list.Items[0].Name != "case-desk" || !list.Items[0].Current {
				t.Fatal(err, list)
			}
			if _, err := s.SelectStyle(ctx, "alice", "case-desk"); !errors.Is(err, ErrStyleLocked) {
				t.Fatal(err)
			}
			if p, err := s.Reset(ctx, "alice"); err != nil || p.Style.Name != "case-desk" || !p.StyleLocked {
				t.Fatal(err, p)
			}
			if err := s.PatchUnit(ctx, "4", map[string]json.RawMessage{"locks": json.RawMessage(`{"style":false}`)}); err != nil {
				t.Fatal(err)
			}
			assertStyle("alice", "full", false)
			assertStyle("bob", "desk-x", false)
			if err := s.RemoveStyle(ctx, "desk-x"); err != nil {
				t.Fatal(err)
			}
			assertStyle("bob", "case-desk", false)
			if err := s.SavePlatform(ctx, "style", []byte(lib), files); err != nil {
				t.Fatal(err)
			}
			assertStyle("bob", "desk-x", false)
			if p, err := s.Reset(ctx, "bob"); err != nil || p.Style.Name != "case-desk" {
				t.Fatal(err, p)
			}
			if _, err := s.SetUnitPaused(ctx, true); err != nil {
				t.Fatal(err)
			}
			assertStyle("bob", "clean", false)
			assertStyle("alice", "full", false)
		})
	}
}

func TestSkinAvailabilityAndPersonalRestoreAcrossReplicas(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(map[bool]string{false: "sqlite", true: "postgres"}[pg], func(t *testing.T) {
			ctx := context.Background()
			s := styleStore(t, pg)
			replica, err := New(s.DB, s.Postgres, "../../..")
			if err != nil {
				t.Fatal(err)
			}
			if _, err = s.DB.Exec("INSERT INTO users(id) VALUES ('alice'),('bob'),('carol')"); err != nil {
				t.Fatal(err)
			}
			style := []byte(`{"name":"office","kind":"style","version":"1","title":"办公","layout":[{"op":"hide","target":"nav.knowledge"}]}`)
			if err = s.SavePlatform(ctx, "style", style, nil); err != nil {
				t.Fatal(err)
			}
			if _, err = replica.SelectStyle(ctx, "alice", "office"); err != nil {
				t.Fatal(err)
			}
			assertCount := func(name string, count int) {
				t.Helper()
				overview, err := s.UnitOverview(ctx, "alice")
				if err != nil {
					t.Fatal(err)
				}
				if !slices.ContainsFunc(overview.Styles, func(skin SkinSummary) bool { return skin.Name == name && skin.InUse == count }) {
					t.Fatalf("%s: want %d members, got %+v", name, count, overview.Styles)
				}
			}
			assertCount("office", 1)
			assertCount("clean", 2)
			if err = s.PatchUnit(ctx, "0", map[string]json.RawMessage{"styles": json.RawMessage(`{"unavailable":["office"]}`)}); err != nil {
				t.Fatal(err)
			}
			list, err := replica.ListStyles(ctx, "alice")
			if err != nil || slices.ContainsFunc(list.Items, func(style StyleSummary) bool { return style.Name == "office" }) {
				t.Fatal(list, err)
			}
			if p, err := replica.Profile(ctx, "alice"); err != nil || p.Style.Name != "clean" {
				t.Fatal(p.Style, err)
			}
			assertCount("office", 0)
			assertCount("clean", 3)
			p, err := replica.ApplyLayout(ctx, "alice", []Operation{{Op: "show", Target: "nav.group-chat"}})
			if err != nil || !slices.ContainsFunc(p.Regions["nav"], func(c Component) bool { return c.ID == "nav.group-chat" }) {
				t.Fatal(p, err)
			}
			if err = s.PatchUnit(ctx, "1", map[string]json.RawMessage{"locks": json.RawMessage(`{"hidden":["nav.group-chat"]}`)}); err != nil {
				t.Fatal(err)
			}
			if p, err = replica.Profile(ctx, "alice"); err != nil || !slices.Contains(p.Hidden, "nav.group-chat") ||
				slices.ContainsFunc(p.Adjustments, func(a Adjustment) bool { return a.ID == "nav.group-chat" }) {
				t.Fatal(p, err)
			}
			if err = s.PatchUnit(ctx, "2", map[string]json.RawMessage{"default_style": json.RawMessage(`"office"`)}); err == nil {
				t.Fatal("accepted unavailable default")
			}
			if err = s.PatchUnit(ctx, "2", map[string]json.RawMessage{
				"default_style": json.RawMessage(`"office"`), "styles": json.RawMessage(`{"unavailable":["clean"]}`),
			}); err != nil {
				t.Fatal(err)
			}
			assertCount("office", 3)
			if err = s.RemoveStyle(ctx, "office"); err != nil {
				t.Fatal(err)
			}
			assertCount("clean", 3)
			if list, err = replica.ListStyles(ctx, "alice"); err != nil || !slices.ContainsFunc(list.Items, func(item StyleSummary) bool { return item.Name == "clean" && item.Default && item.Current }) {
				t.Fatal(list, err)
			}
		})
	}
}
