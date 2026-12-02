package pack

import (
	"context"
	"reflect"
	"slices"
	"strings"
	"testing"
)

func TestPlatformProfileComposition(t *testing.T) {
	for _, mode := range []string{"sqlite", "postgres"} {
		t.Run(mode, func(t *testing.T) {
			ctx := context.Background()
			s := styleStore(t, mode == "postgres")
			replica, err := New(s.DB, s.Postgres, "../../..")
			if err != nil {
				t.Fatal(err)
			}
			baseline, err := replica.SelectStyle(ctx, "alice", "clean")
			if err != nil {
				t.Fatal(err)
			}
			replica.Styles["clean"] = Package{Manifest: Manifest{Name: "clean", Version: "1", Title: "清爽版", Kind: "style",
				Layout:  []Operation{{Op: "show", Target: "nav.apps"}},
				Strings: map[string]string{"factory.hero.title": "风格"}}, Source: "builtin", Enabled: true}
			body := `{"name":"unit","kind":"unit","version":"same label","title":"本单位",
				"locks":{"hidden":["nav.apps"]},"strings":{"factory.hero.title":"单位","other":""},
				"layout":[{"op":"set","target":"nav.factory","title":"单位入口","icon":"code"},{"op":"set","target":"fixed.chat","title":"忽略"}]}`
			if err := s.SavePlatform(ctx, "unit", []byte(body), nil); err != nil {
				t.Fatal(err)
			}
			profile, err := replica.Profile(ctx, "alice")
			if err != nil {
				t.Fatal(err)
			}
			if !slices.Contains(profile.Hidden, "nav.apps") || len(profile.Warnings) != 3 ||
				profile.Strings["factory.hero.title"] != "单位" || len(profile.Strings) != 1 || profile.Packs[0].Version != "1" ||
				!slices.ContainsFunc(profile.Regions["nav"], func(c Component) bool { return c.ID == "nav.factory" && c.Title == "单位入口" && c.Icon == "code" }) ||
				profile.Version == baseline.Version {
				t.Fatalf("unexpected profile: %+v", profile)
			}
			again, err := replica.Profile(ctx, "alice")
			if err != nil || !reflect.DeepEqual(again, profile) {
				t.Fatal(err, again)
			}
			if err := s.SavePlatform(ctx, "unit", []byte(body), nil); err != nil {
				t.Fatal(err)
			}
			next, err := replica.Profile(ctx, "alice")
			if err != nil || next.Packs[0].Version != "2" || next.Version == profile.Version {
				t.Fatal(err, next)
			}
			list, err := s.List(ctx, "alice")
			if err != nil || len(list) == 0 {
				t.Fatal(err, list)
			}
		})
	}
}

func TestProfileLoadsOnlySelectedFilesOnCacheMiss(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(map[bool]string{false: "sqlite", true: "postgres"}[pg], func(t *testing.T) {
			s := styleStore(t, pg)
			ctx := context.Background()
			raw := []byte(`{"name":"unselected","kind":"style","version":"1","title":"未选风格"}`)
			if err := s.SavePlatform(ctx, "style", raw, nil); err != nil {
				t.Fatal(err)
			}
			// Invalid file JSON makes any accidental load of the unselected blob fail.
			if _, err := s.DB.ExecContext(ctx, `UPDATE pack_version SET files='invalid JSON' WHERE name='unselected'`); err != nil {
				t.Fatal(err)
			}
			if p, err := s.Profile(ctx, "alice"); err != nil || p.Style.Name != "full" {
				t.Fatal(err, p.Style)
			}
			if _, err := s.SelectStyle(ctx, "alice", "unselected"); err == nil {
				t.Fatal("selected files were never read")
			}
		})
	}
}

func TestRejectAmbiguousManifestBeforeInstalling(t *testing.T) {
	s := styleStore(t, false)
	ctx := context.Background()
	for _, raw := range []string{
		`{"NAME":"different","name":"intended","version":"1","title":"包"}`,
		`{"name":"same","name":"same","version":"1","title":"包"}`,
		`{"name":"intended","version":"1","title":"包","layout":[{"OP":"hide","op":"show","target":"nav.apps"}]}`,
		`{"name":"intended","version":"1","title":"包","triggers":[{"deliver":{"busy":"queue","Busy":"skip"}}]}`,
	} {
		if _, err := s.SaveFixture(ctx, "alice", []byte(raw), nil); err == nil || !strings.Contains(err.Error(), "重复字段") {
			t.Fatalf("ambiguous manifest: %v", err)
		}
	}
	if err := s.SavePlatform(ctx, "unit", []byte(`{"name":"unit","kind":"unit","version":"1","title":"单位","locks":{"Style":false,"style":true}}`), nil); err == nil || !strings.Contains(err.Error(), "重复字段") {
		t.Fatal(err)
	}
	if p, err := s.Profile(ctx, "alice"); err != nil || len(p.Packs) != 1 || p.Packs[0].Name != "full" {
		t.Fatal(p.Packs, err)
	}
	var count int
	if err := s.DB.QueryRow("SELECT count(*) FROM pack_install").Scan(&count); err != nil || count != 0 {
		t.Fatal(count, err)
	}
}

func TestStoredInstallationOwnsIdentityAndAuthority(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(map[bool]string{false: "sqlite", true: "postgres"}[pg], func(t *testing.T) {
			s := styleStore(t, pg)
			ctx := context.Background()
			for _, row := range []struct{ name, user, source, raw, files string }{
				{"installed", "alice", "user", `{"name":"other","version":"manifest-version","title":"历史包","kind":"style","appearance":{"theme":"military","detail":"lite"},"persona":"persona.txt"}`, `{"persona.txt":"保留历史文件"}`},
				{"old-lock", "alice", "fixture", `{"name":"missing","version":"1","title":"旧布局","kind":"unit","locks":{"style":true,"hidden":["nav.connectors"]}}`, `{}`},
				{"unit", PlatformUser, "unit", `{"name":"other-unit","version":"1","title":"单位包","kind":"style","default_style":"clean","locks":{"style":true}}`, `{}`},
			} {
				if _, err := s.DB.ExecContext(ctx, "INSERT INTO pack_version VALUES("+s.bind(1)+",'1',"+s.bind(2)+","+s.bind(3)+","+s.bind(4)+","+s.bind(5)+",'')", row.name, row.raw, row.files, row.name, row.user); err != nil {
					t.Fatal(err)
				}
				if _, err := s.DB.ExecContext(ctx, "INSERT INTO pack_install VALUES("+s.bind(1)+","+s.bind(2)+",'1',true,"+s.bind(3)+",'')", row.user, row.name, row.source); err != nil {
					t.Fatal(err)
				}
			}
			p, err := s.Profile(ctx, "alice")
			if err != nil || p.Style.Name != "clean" || p.Appearance.Theme != "default" || !p.StyleLocked || slices.Contains(p.Hidden, "nav.connectors") ||
				len(p.Agent.Persona) != 0 {
				t.Fatal(p, err)
			}
			if text, err := s.File(ctx, "alice", "installed", "persona.txt"); err != ErrNotFound || text != "" {
				t.Fatal(text, err)
			}
			if _, err := s.SetUnitPaused(ctx, true); err != nil {
				t.Fatal(err)
			}
			p, err = s.Profile(ctx, "alice")
			if err != nil || p.StyleLocked || slices.Contains(p.Hidden, "nav.connectors") || p.Style.Name != "full" {
				t.Fatal(p, err)
			}
		})
	}
}

func TestCollectionFieldNamesKeepTheirCase(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(map[bool]string{false: "sqlite", true: "postgres"}[pg], func(t *testing.T) {
			s := styleStore(t, pg)
			ctx := context.Background()
			raw := []byte(`{"name":"cases","version":"1","title":"案件","collections":[{"name":"cases","fields":{"status":"string","Status":"boolean"}}]}`)
			p, err := s.SaveFixture(ctx, "alice", raw, nil)
			if err != nil {
				t.Fatal(err)
			}
			if len(p.Agent.Collections) != 1 {
				t.Fatal(p.Agent.Collections)
			}
			fields := p.Agent.Collections[0].Fields
			if len(fields) != 2 || fields["status"] != "string" || fields["Status"] != "boolean" {
				t.Fatal(fields)
			}
			raw = []byte(`{"name":"cases","version":"2","title":"案件","collections":[{"name":"cases","fields":{"status":"string","status":"boolean"}}]}`)
			if _, err := s.SaveFixture(ctx, "alice", raw, nil); err == nil || !strings.Contains(err.Error(), "重复字段") {
				t.Fatal(err)
			}
		})
	}
}

func TestPlatformScopeAndUnitRetention(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(map[bool]string{false: "sqlite", true: "postgres"}[pg], func(t *testing.T) {
			ctx := context.Background()
			s := styleStore(t, pg)
			style := []byte(`{"name":"office","kind":"style","version":"label","title":"办公","preview":"assets/preview.svg","brand":{"name":"忽略"},"persona":"persona.md","layout":[{"op":"set","target":"nav.skills","title":"不改名"},{"op":"show","target":"nav.apps"}]}`)
			files := map[string]string{"assets/preview.svg": "<svg/>", "persona.md": "忽略"}
			m, err := Parse(style, files, TrustPlatform)
			if err != nil || len(m.Warnings) != 3 || len(m.Layout) != 1 || m.Persona != "" {
				t.Fatal(m, err)
			}
			if _, err = Parse(style, files, TrustBuiltin); err == nil {
				t.Fatal("built-in accepted forbidden content")
			}
			if err = s.SavePlatform(ctx, "style", style, files); err != nil {
				t.Fatal(err)
			}
			unit := []byte(`{"name":"unit","kind":"unit","title":"单位","layout":[{"op":"hide","target":"nav.apps"}],"miniapps":[{"name":"roundtable","open":true}],"brand":{"product_name":"ignored"}}`)
			for range 23 {
				if err = s.SavePlatform(ctx, "unit", unit, nil); err != nil {
					t.Fatal(err)
				}
			}
			var count int
			if err = s.DB.QueryRow("SELECT count(*) FROM pack_version WHERE name='unit'").Scan(&count); err != nil || count != 20 {
				t.Fatal(count, err)
			}
			p, raw, err := s.platformInstall(ctx, s.DB, "unit", "unit")
			if err != nil || p.Manifest.Version != "23" || len(p.Manifest.Miniapps) != 1 || strings.Contains(string(raw), "brand") {
				t.Fatal(p, err)
			}
			if _, err = s.SelectStyle(ctx, "alice", "office"); err != nil {
				t.Fatal(err)
			}
			if _, err = s.ApplyLayout(ctx, "alice", []Operation{{Op: "show", Target: "nav.apps"}}); err == nil {
				t.Fatal("unit-hidden entry reopened")
			}
			if _, err = s.SetUnitPaused(ctx, true); err != nil {
				t.Fatal(err)
			}
			p1, err := s.Profile(ctx, "alice")
			if err != nil || p1.Style.Name != "full" {
				t.Fatal(p1.Style, err)
			}
			if _, err = s.SetUnitPaused(ctx, false); err != nil {
				t.Fatal(err)
			}
			p2, err := s.Profile(ctx, "alice")
			if err != nil || p2.Style.Name != "office" || !slices.Contains(p2.Hidden, "nav.apps") {
				t.Fatal(p2.Style, p2.Hidden, err)
			}
		})
	}
}
