package pack

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
)

func TestUnitPublicationLifecycle(t *testing.T) {
	for _, mode := range []string{"sqlite", "postgres"} {
		t.Run(mode, func(t *testing.T) {
			ctx := context.Background()
			s := styleStore(t, mode == "postgres")
			baseline, err := s.Profile(ctx, "alice")
			if err != nil {
				t.Fatal(err)
			}
			raw := json.RawMessage(`{"name":"unit","kind":"unit","version":"作者版本","title":"单位","layout":[{"op":"hide","target":"nav.missing"}]}`)
			files := map[string]string{}
			if err := s.SavePlatform(ctx, "unit", raw, files); err != nil {
				t.Fatal(err)
			}
			start := make(chan struct{})
			results := make(chan error, 2)
			var wg sync.WaitGroup
			for _, patch := range []map[string]json.RawMessage{
				{"default_style": json.RawMessage(`"full"`)},
				{"locks": json.RawMessage(`{"hidden":["nav.apps"]}`)},
			} {
				wg.Go(func() {
					<-start
					results <- s.PatchUnit(ctx, "1", patch)
				})
			}
			close(start)
			wg.Wait()
			a, b := <-results, <-results
			if !((a == nil && errors.Is(b, ErrUnitChanged)) || (b == nil && errors.Is(a, ErrUnitChanged))) {
				t.Fatal(a, b)
			}
			overview, err := s.UnitOverview(ctx, "alice")
			if err != nil || overview.Version != "2" || len(overview.Warnings) != 1 {
				t.Fatal(err, overview)
			}
			if _, err := s.SetUnitPaused(ctx, true); err != nil {
				t.Fatal(err)
			}
			profile, err := s.Profile(ctx, "alice")
			if err != nil || !reflect.DeepEqual(profile, baseline) {
				t.Fatal(err, profile)
			}
			if err := s.PatchUnit(ctx, "2", map[string]json.RawMessage{"strings": json.RawMessage(`{"a":"b"}`)}); err != nil {
				t.Fatal(err)
			}
			overview, err = s.UnitOverview(ctx, "alice")
			if err != nil || overview.Version != "3" || !overview.Paused {
				t.Fatal(err, overview)
			}
		})
	}
}

func TestUnitDeliveryRoundTripAndInvalidInput(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(map[bool]string{false: "sqlite", true: "postgres"}[pg], func(t *testing.T) {
			ctx := context.Background()
			source := styleStore(t, pg)
			target := styleStore(t, pg)
			style := PackageInput{json.RawMessage(`{"kind":"style","name":"office","title":"办公","version":"1","preview":"preview.svg"}`), map[string]string{"preview.svg": "<svg/>"}}
			input := UnitDelivery{Format: UnitDeliveryFormat, Unit: json.RawMessage(`{"name":"unit","title":"单位","kind":"unit","default_style":"office","locks":{"hidden":["nav.apps"]},"strings":{"home.title":"你好"},"miniapps":[{"name":"roundtable","open":true}]}`), Styles: []PackageInput{style}, Miniapps: []PackageInput{}}
			if _, err := source.ImportUnit(ctx, input, false); err != nil {
				t.Fatal(err)
			}
			if _, err := source.SetUnitPaused(ctx, true); err != nil {
				t.Fatal(err)
			}
			exported, err := source.ExportUnit(ctx)
			if err != nil || exported.Format != UnitDeliveryFormat || len(exported.Styles) != 1 || exported.Miniapps == nil || len(exported.Miniapps) != 0 {
				t.Fatal(err, exported)
			}
			before, err := target.ExportUnit(ctx)
			if err != nil {
				t.Fatal(err)
			}
			preview, err := target.ImportUnit(ctx, exported, true)
			if err != nil || !slices.Contains(preview.Entries.Added, "nav.apps") || !slices.Contains(preview.Styles.Added, "office") || !slices.Contains(preview.Copy.Added, "home.title") || !slices.Contains(preview.Miniapps.Added, "roundtable") {
				t.Fatal(err, preview)
			}
			invalid := exported
			invalid.Miniapps = []PackageInput{style}
			for _, dryRun := range []bool{false, true} {
				if _, err = target.ImportUnit(ctx, invalid, dryRun); err == nil || err.Error() != "请选择小程序文件" {
					t.Fatal(err)
				}
			}
			invalid = exported
			invalid.Styles = append(slices.Clone(exported.Styles), PackageInput{Manifest: json.RawMessage(`{"name":"full","kind":"style","title":"冲突","version":"1"}`)})
			if _, err = target.ImportUnit(ctx, invalid, false); err == nil {
				t.Fatal("invalid import accepted")
			}
			if after, err := target.ExportUnit(ctx); err != nil || !reflect.DeepEqual(after, before) {
				t.Fatal(err, after, before)
			}
			if _, err = target.ImportUnit(ctx, exported, false); err != nil {
				t.Fatal(err)
			}
			result, err := target.ExportUnit(ctx)
			if err != nil || !reflect.DeepEqual(result, exported) {
				t.Fatal(err, result, exported)
			}
			if p, err := target.Profile(ctx, "alice"); err != nil || p.Style.Name != "office" || !slices.Contains(p.Hidden, "nav.apps") {
				t.Fatal(p.Style, p.Hidden, err)
			}
		})
	}
}

func TestUnitSkillCatalogSources(t *testing.T) {
	ctx := context.Background()
	store := styleStore(t, false)
	profile, err := store.Profile(ctx, "alice")
	if err != nil || profile.SkillsMarketAndMine {
		t.Fatal(err, profile.SkillsMarketAndMine)
	}
	if err := store.PatchUnit(ctx, "0", map[string]json.RawMessage{"skills_market_and_mine": json.RawMessage("true")}); err != nil {
		t.Fatal(err)
	}
	exported, err := store.ExportUnit(ctx)
	if err != nil {
		t.Fatal(err)
	}
	target := styleStore(t, false)
	preview, err := target.ImportUnit(ctx, exported, true)
	if err != nil || !slices.Contains(preview.Entries.Added, "技能页来源") {
		t.Fatal(err, preview)
	}
	if _, err := target.ImportUnit(ctx, exported, false); err != nil {
		t.Fatal(err)
	}
	profile, err = target.Profile(ctx, "alice")
	if err != nil || !profile.SkillsMarketAndMine {
		t.Fatal(err, profile.SkillsMarketAndMine)
	}
	profile, err = target.SelectStyle(ctx, "alice", "clean")
	if err != nil || !profile.SkillsMarketAndMine {
		t.Fatal(err, profile.SkillsMarketAndMine)
	}
	if err := target.PatchUnit(ctx, "", map[string]json.RawMessage{"skills_market_and_mine": json.RawMessage("false")}); err != nil {
		t.Fatal(err)
	}
	profile, err = target.Profile(ctx, "alice")
	if err != nil || profile.SkillsMarketAndMine {
		t.Fatal(err, profile.SkillsMarketAndMine)
	}
}

func TestUnitNavigationEntryLimit(t *testing.T) {
	s := styleStore(t, false)
	ctx := context.Background()
	manifest := Manifest{Name: UnitName, Kind: "unit", Version: "1", Title: "单位"}
	for i := range MaxUnitNavEntries - len(s.Original.Regions["nav"]) {
		manifest.Components = append(manifest.Components, Component{
			ID: "unit.link-" + strconv.Itoa(i), Title: "链接", Kind: "link", URL: "https://example.com/",
			Regions: []string{"nav"},
		})
	}
	if err := s.SavePlatform(ctx, "unit", mustJSON(manifest), nil); err != nil {
		t.Fatal(err)
	}
	manifest.Components = append(manifest.Components, Component{
		ID: "unit.overflow", Title: "额外链接", Kind: "link", URL: "https://example.com/",
		Regions: []string{"nav"},
	})
	if err := s.PatchUnit(ctx, "1", map[string]json.RawMessage{"components": mustJSON(manifest.Components)}); err == nil ||
		!strings.Contains(err.Error(), "64 个导航入口") {
		t.Fatalf("expected a clear limit error, got %v", err)
	}
	if err := s.SavePlatform(ctx, "unit", mustJSON(manifest), nil); err == nil ||
		!strings.Contains(err.Error(), "64 个导航入口") {
		t.Fatalf("expected the same limit for import, got %v", err)
	}
	// A migration writes the immutable release and can inherit more than 64.
	manifest.Version = "2"
	raw, files := mustJSON(manifest), []byte("{}")
	if err := s.write(ctx, PlatformUser, func(q queryer) error {
		return s.save(ctx, q, PlatformUser, "unit", manifest, raw, files, packageDigest(raw, files), "2026-11-23T00:00:00Z")
	}); err != nil {
		t.Fatal(err)
	}
	if err := s.PatchUnit(ctx, "2", map[string]json.RawMessage{"default_style": json.RawMessage(`"full"`)}); err != nil {
		t.Fatalf("editing an inherited configuration should work: %v", err)
	}
}

func TestUnitControlsSiteVisitsBadge(t *testing.T) {
	base := original(t)
	skin := Package{Source: "style", Enabled: true, Manifest: Manifest{
		Name: "skin", Layout: []Operation{{Op: "show", Target: "sidebar.visits"}},
	}}
	visitsVisible := func(profile Profile) bool {
		return slices.ContainsFunc(profile.Regions["sidebar.badges"], func(c Component) bool { return c.ID == "sidebar.visits" })
	}
	if visitsVisible(Resolve(base, []Package{skin})) {
		t.Fatal("a skin must not enable visit statistics before the unit enables them")
	}
	unit := Package{Source: "unit", Enabled: true, Manifest: Manifest{
		Name: UnitName, Layout: []Operation{{Op: "show", Target: "sidebar.visits"}},
	}}
	if !visitsVisible(Resolve(base, []Package{unit, skin})) {
		t.Fatal("the unit's visit badge was not applied")
	}
	unit.Manifest.Locks = &Locks{Hidden: []string{"sidebar.visits"}}
	if visitsVisible(Resolve(base, []Package{unit, skin})) {
		t.Fatal("a skin must not restore a unit-hidden badge")
	}
}

func TestMigratedUnitPreservesNavigationOverridesAcrossSkins(t *testing.T) {
	ctx := context.Background()
	store := styleStore(t, false)
	raw := []byte(`{
	  "name":"unit","kind":"unit","title":"单位设置",
	  "components":[
	    {"id":"admin-link.office","title":"办公系统","kind":"link","url":"https://office.example","regions":["nav"]},
	    {"id":"admin-link.hidden","title":"未开放","kind":"link","url":"https://hidden.example","regions":["nav"]}
	  ],
	  "layout":[
	    {"op":"set","target":"nav.factory","title":"智能工厂","icon":"rocket","open_mode":"panel"},
	    {"op":"add","component":"admin-link.office","region":"nav","first":true},
	    {"op":"add","component":"admin-link.hidden","region":"nav","after":"admin-link.office"},
	    {"op":"move","target":"nav.factory","region":"nav","after":"admin-link.office"}
	  ],
	  "locks":{"hidden":["admin-link.hidden","nav.apps"]}
	}`)
	if err := store.SavePlatform(ctx, "unit", raw, nil); err != nil {
		t.Fatal(err)
	}
	for _, skin := range []string{"full", "clean"} {
		profile, err := store.SelectStyle(ctx, "alice", skin)
		if err != nil {
			t.Fatal(err)
		}
		nav := profile.Regions["nav"]
		office := slices.IndexFunc(nav, func(c Component) bool { return c.ID == "admin-link.office" })
		factoryIndex := slices.IndexFunc(nav, func(c Component) bool { return c.ID == "nav.factory" })
		if office < 0 || (skin == "full" && factoryIndex != office+1) {
			t.Fatalf("%s lost the migrated entries or order: %v", skin, nav)
		}
		if factoryIndex < 0 {
			profile, err = store.ApplyLayout(ctx, "alice", []Operation{{Op: "show", Target: "nav.factory"}})
			if err != nil {
				t.Fatal(err)
			}
			nav = profile.Regions["nav"]
			factoryIndex = slices.IndexFunc(nav, func(c Component) bool { return c.ID == "nav.factory" })
			if factoryIndex < 0 {
				t.Fatal("member could not restore an entry hidden only by the skin")
			}
		}
		factory := nav[factoryIndex]
		if factory.Title != "智能工厂" || factory.Icon != "rocket" || factory.OpenMode != "panel" {
			t.Fatalf("%s lost migrated factory settings: %+v", skin, factory)
		}
		for _, id := range []string{"admin-link.hidden", "nav.apps"} {
			if !slices.Contains(profile.Hidden, id) || slices.ContainsFunc(nav, func(c Component) bool { return c.ID == id }) {
				t.Fatalf("%s restored %s", skin, id)
			}
		}
	}
}

func TestUnitShortcutsAcrossSkinsAndPersonalRestore(t *testing.T) {
	ctx := context.Background()
	store := styleStore(t, false)
	raw := []byte(`{
	  "name":"unit","kind":"unit","title":"单位设置",
	  "components":[
	    {"id":"unit.portal","title":"办公","kind":"link","url":"https://office.example","regions":["nav"]},
	    {"id":"unit.nav-action","title":"日报","kind":"action","action":{"type":"new_chat","prompt":"写日报"},"regions":["nav"]},
	    {"id":"unit.more-action","title":"润色","kind":"action","action":{"type":"new_chat","prompt":"润色报告","send":true},"regions":["composer.more"]}
	  ],
	  "layout":[
	    {"op":"add","region":"nav","component":"unit.portal"},
	    {"op":"add","region":"nav","component":"unit.nav-action"},
	    {"op":"add","region":"composer.more","component":"unit.more-action"}
	  ],
	  "locks":{"hidden":["unit.nav-action"]}
	}`)
	if err := store.SavePlatform(ctx, "unit", raw, nil); err != nil {
		t.Fatal(err)
	}
	for _, skin := range []string{"full", "military", "win98", "clean"} {
		profile, err := store.SelectStyle(ctx, "alice", skin)
		if err != nil {
			t.Fatal(err)
		}
		has := func(region, id string) bool {
			return slices.ContainsFunc(profile.Regions[region], func(c Component) bool { return c.ID == id })
		}
		if !has("nav", "unit.portal") || !has("composer.more", "unit.more-action") ||
			has("nav", "unit.nav-action") {
			t.Fatalf("wrong shortcut visibility for %s", skin)
		}
	}
	profile, err := store.ApplyLayout(ctx, "alice", []Operation{{Op: "hide", Target: "unit.portal"}, {Op: "hide", Target: "unit.more-action"}})
	if err != nil {
		t.Fatal(err)
	}
	if slices.ContainsFunc(profile.Regions["nav"], func(c Component) bool { return c.ID == "unit.portal" }) ||
		slices.ContainsFunc(profile.Regions["composer.more"], func(c Component) bool { return c.ID == "unit.more-action" }) {
		t.Fatal("personal layout could not hide unit shortcuts")
	}
	profile, err = store.ApplyLayout(ctx, "alice", []Operation{{Op: "show", Target: "unit.portal"}, {Op: "show", Target: "unit.more-action"}})
	if err != nil {
		t.Fatal(err)
	}
	if !slices.ContainsFunc(profile.Regions["nav"], func(c Component) bool { return c.ID == "unit.portal" }) ||
		!slices.ContainsFunc(profile.Regions["composer.more"], func(c Component) bool { return c.ID == "unit.more-action" }) {
		t.Fatal("personal layout could not restore unit shortcuts")
	}
	if _, err := store.ApplyLayout(ctx, "alice", []Operation{{Op: "show", Target: "unit.nav-action"}}); err == nil {
		t.Fatal("personal layout restored a shortcut hidden by the unit")
	}
}

func TestMiniappDelivery(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(fmt.Sprint(pg), func(t *testing.T) {
			ctx := context.Background()
			source, target := styleStore(t, pg), styleStore(t, pg)
			item := PackageInput{Manifest: json.RawMessage(`{"name":"todo","kind":"miniapp","version":"1","title":"待办","permissions":["sessions.read"],"layout":[{"op":"hide","target":"right.files"}],"components":[{"id":"todo.panel","title":"待办","kind":"iframe","entry":"todo.html","regions":["right"]}]}`), Files: map[string]string{"todo.html": "<h1>待办</h1>"}}
			preview, err := source.PreviewMiniapp(ctx, item)
			if err != nil || len(preview.Warnings) != 1 || preview.Right != "todo.panel" {
				t.Fatal(preview, err)
			}
			if err = source.SavePlatform(ctx, "miniapp", item.Manifest, item.Files); err != nil {
				t.Fatal(err)
			}
			settings := json.RawMessage(`[{"name":"todo","open":true},{"name":"roundtable","open":true}]`)
			if err = source.PatchUnit(ctx, "0", map[string]json.RawMessage{"miniapps": settings}); err != nil {
				t.Fatal(err)
			}
			delivery, err := source.ExportUnit(ctx)
			if err != nil || len(delivery.Miniapps) != 1 {
				t.Fatal(len(delivery.Miniapps), err)
			}
			delta, err := target.ImportUnit(ctx, delivery, true)
			if err != nil || !slices.Contains(delta.Miniapps.Added, "todo") {
				t.Fatal(delta, err)
			}
			if _, err = target.File(ctx, "u", "todo", "todo.html"); !errors.Is(err, ErrNotFound) {
				t.Fatal("preview changed installation", err)
			}
			if _, err = target.ImportUnit(ctx, delivery, false); err != nil {
				t.Fatal(err)
			}
			if content, err := target.File(ctx, "u", "todo", "todo.html"); err != nil || content != item.Files["todo.html"] {
				t.Fatal(content, err)
			}
			p, err := target.Profile(ctx, "u")
			if err != nil || len(p.Miniapps) != 2 || len(p.Miniapps[0].Permissions) != 1 || p.Miniapps[0].Permissions[0].Name != "sessions.read" || p.Miniapps[0].Name != "todo" || p.Miniapps[1].Name != "roundtable" {
				t.Fatal(p.Miniapps, err)
			}
			if err := target.RemoveMiniapp(ctx, "todo"); err != nil {
				t.Fatal(err)
			}
			if _, err := target.File(ctx, "u", "todo", "todo.html"); !errors.Is(err, ErrNotFound) {
				t.Fatal("removed file remained available", err)
			}
		})
	}
}

func TestUnitHomeSettingsAndSkinVisibility(t *testing.T) {
	ctx := context.Background()
	s := styleStore(t, false)
	baseline, err := s.Profile(ctx, "alice")
	if err != nil || baseline.Home != nil {
		t.Fatal(err, baseline.Home)
	}
	for _, home := range []string{
		`{"content":"unknown"}`,
		`{"content":"skills","featured_skills":["duplicate","duplicate"]}`,
		`{"content":"cases","cases":["1","2","3","4","5"]}`,
	} {
		if err := s.PatchUnit(ctx, "0", map[string]json.RawMessage{"home": json.RawMessage(home)}); err == nil {
			t.Fatalf("accepted invalid home: %s", home)
		}
	}
	home := json.RawMessage(`{"content":"skills","featured_skills":["org/one"],"cases":["case-a"]}`)
	if err := s.PatchUnit(ctx, "0", map[string]json.RawMessage{"home": home}); err != nil {
		t.Fatal(err)
	}
	unit, err := s.UnitOverview(ctx, "alice")
	if err != nil || unit.Settings.Home == nil || !slices.Equal(unit.Settings.Home.Cases, []string{"case-a"}) {
		t.Fatal(err, unit.Settings.Home)
	}
	style, err := Parse([]byte(`{"name":"simple","kind":"style","title":"简洁","version":"1","home":{"content":"cases"},"layout":[{"op":"hide","target":"home.suggestions"}]}`), nil, TrustPlatform)
	if err != nil || style.Home != nil || !slices.Contains(style.Warnings, "已忽略字段: home") {
		t.Fatal(err, style)
	}
	profile := Resolve(s.Original, []Package{
		{Manifest: unit.Settings, Source: "unit", Enabled: true},
		{Manifest: style, Source: "style", Enabled: true},
	})
	if !reflect.DeepEqual(profile.Home, unit.Settings.Home) || !slices.Contains(profile.Hidden, "home.suggestions") {
		t.Fatal(profile.Home, profile.Hidden)
	}
}

func TestUnitPatchWithObsoleteComposerLayout(t *testing.T) {
	ctx := context.Background()
	s := styleStore(t, false)
	legacy := map[string]json.RawMessage{
		"layout": json.RawMessage(`[
			{"op":"move","target":"composer.model","region":"composer.more"},
			{"op":"hide","target":"composer.upload"},
			{"op":"hide","target":"composer.connector.accounts"}
		]`),
		"locks": json.RawMessage(`{"hidden":["composer.connector.accounts"]}`),
	}
	if err := s.PatchUnit(ctx, "0", legacy); err != nil {
		t.Fatal(err)
	}
	profile, err := s.Profile(ctx, "alice")
	if err != nil || len(profile.Warnings) != 4 || len(profile.Regions["composer.more"]) != 0 ||
		slices.Contains(profile.Hidden, "composer.connector.accounts") || len(profile.Regions["composer.toolbar"]) != 3 {
		t.Fatal(err, profile.Regions, profile.Warnings, profile.Hidden)
	}
	if err := s.PatchUnit(ctx, "1", map[string]json.RawMessage{"default_style": json.RawMessage(`"clean"`)}); err != nil {
		t.Fatal(err)
	}
	profile, err = s.Profile(ctx, "alice")
	if err != nil || profile.Style.Name != "clean" || len(profile.Warnings) != 4 {
		t.Fatal(err, profile.Style, profile.Warnings)
	}
}

func TestUnitPatchRejectsShortcutsOutsideInputMenu(t *testing.T) {
	for _, region := range []string{"composer.toolbar", "home"} {
		t.Run(region, func(t *testing.T) {
			for _, declared := range []string{region, "composer.more"} {
				s := styleStore(t, false)
				fields := map[string]json.RawMessage{
					"components": json.RawMessage(fmt.Sprintf(`[{"id":"unit.report","title":"写报告","kind":"action","action":{"type":"new_chat"},"regions":[%q]}]`, declared)),
					"layout":     json.RawMessage(fmt.Sprintf(`[{"op":"add","component":"unit.report","region":%q}]`, region)),
				}
				err := s.PatchUnit(context.Background(), "0", fields)
				if err == nil || !strings.Contains(err.Error(), "输入框的「快捷操作」") {
					t.Fatalf("PatchUnit with declared region %s returned %v", declared, err)
				}
			}
		})
	}
}

// Quick actions saved before the "+" menu redesign could sit in the retired composer
// region. They are read as the menu's quick-action group so later saves keep working (I5).
func TestUnitPatchKeepsRetiredComposerShortcutsUsable(t *testing.T) {
	ctx := context.Background()
	s := styleStore(t, false)
	legacy := map[string]json.RawMessage{
		"components": json.RawMessage(`[{"id":"unit.report","title":"写报告","kind":"action","action":{"type":"new_chat"},"regions":["nav","composer","composer.more"]}]`),
		"layout":     json.RawMessage(`[{"op":"add","component":"unit.report","region":"composer"}]`),
	}
	if err := s.PatchUnit(ctx, "", legacy); err != nil {
		t.Fatalf("legacy shortcut was rejected: %v", err)
	}
	if err := s.PatchUnit(ctx, "", map[string]json.RawMessage{"strings": json.RawMessage(`{"a":"b"}`)}); err != nil {
		t.Fatalf("unrelated save after legacy shortcut failed: %v", err)
	}
	p, err := s.Profile(ctx, "alice")
	if err != nil {
		t.Fatal(err)
	}
	if ids := regionIDs(p.Regions["composer.more"]); !slices.Contains(ids, "unit.report") {
		t.Fatalf("legacy shortcut not in quick actions: %v", ids)
	}
	if ids := regionIDs(p.Regions["composer"]); slices.Contains(ids, "unit.report") {
		t.Fatalf("legacy shortcut leaked into the menu items: %v", ids)
	}
}

func regionIDs(entries []Component) []string {
	ids := make([]string, 0, len(entries))
	for _, e := range entries {
		ids = append(ids, e.ID)
	}
	return ids
}
