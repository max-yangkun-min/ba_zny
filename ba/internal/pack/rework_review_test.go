package pack

import (
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"testing"
)

func TestPauseStopsBuiltInAppsUntilResume(t *testing.T) {
	ctx := context.Background()
	for _, pg := range []bool{false, true} {
		for _, name := range []string{"case-desk", "roundtable"} {
			t.Run(map[bool]string{false: "sqlite", true: "postgres"}[pg]+"/"+name, func(t *testing.T) {
				s := styleStore(t, pg)
				if name == "case-desk" {
					addCaseDeskFixture(t, s)
				}
				if err := s.SavePlatform(ctx, "unit", []byte(fmt.Sprintf(`{"name":"unit","kind":"unit","title":"单位","miniapps":[{"name":%q,"open":true}]}`, name)), nil); err != nil {
					t.Fatal(err)
				}
				check := func(want string, active bool) {
					t.Helper()
					p, err := s.Profile(ctx, "alice")
					if err != nil || p.Style.Name != want || slices.ContainsFunc(p.Regions["nav"], func(c Component) bool { return c.Pack == name }) != active {
						t.Fatal(p.Style, p.Regions["nav"], err)
					}
					pkg, enabled, err := s.MiniappActivation(ctx, s.DB, "alice", name)
					if err != nil || enabled != active || (active && len(pkg.Manifest.Triggers) == 0) {
						t.Fatal(pkg.Manifest.Name, enabled, err)
					}
				}
				check("clean", true)
				if _, err := s.SetUnitPaused(ctx, true); err != nil {
					t.Fatal(err)
				}
				check("clean", false)
				if _, err := s.SetUnitPaused(ctx, false); err != nil {
					t.Fatal(err)
				}
				check("clean", true)
			})
		}
	}
}

func TestValidateBeforeIgnoringManifestContent(t *testing.T) {
	ctx := context.Background()
	s := styleStore(t, false)
	for _, fields := range []string{`"strings":[]`, `"persona":"missing.md"`, `"layout":[{"op":"set"}]`, `"components":[{"id":"office.page","kind":"iframe","title":"Page","entry":"missing.html","regions":["nav"]}]`, `"triggers":[{"function":"fn.js","deliver":[]}]`, `"brand":{"logo":"missing.svg"}`} {
		t.Run(fields, func(t *testing.T) {
			input := PackageInput{Manifest: json.RawMessage(`{"name":"office","kind":"style","version":"1","title":"办公",` + fields + `}`), Files: map[string]string{"fn.js": ""}}
			if _, err := s.PreviewStyle(ctx, input); err == nil {
				t.Fatal("preview accepted invalid content")
			}
			if err := s.SavePlatform(ctx, "style", input.Manifest, input.Files); err == nil {
				t.Fatal("upload accepted invalid content")
			}
			in := UnitDelivery{Format: UnitDeliveryFormat, Unit: defaultUnitManifest(), Styles: []PackageInput{input}}
			if _, err := s.ImportUnit(ctx, in, false); err == nil {
				t.Fatal("import accepted invalid content")
			}
		})
	}
}

func TestInstalledDeliveryFitsEncodedImportLimit(t *testing.T) {
	ctx := context.Background()
	s := styleStore(t, false)
	svg := "<svg><desc>" + strings.Repeat("a", 5<<20) + "</desc></svg>"
	files := map[string]string{"preview.svg": svg}
	for i := range 7 {
		raw := json.RawMessage(fmt.Sprintf(`{"name":"office-%d","kind":"style","version":"1","title":"办公","preview":"preview.svg"}`, i))
		err := s.SavePlatform(ctx, "style", raw, files)
		if i < 6 && err != nil || i == 6 && (err == nil || !strings.Contains(err.Error(), "总大小已达上限")) {
			t.Fatal(i, err)
		}
	}

	copy := mustJSON(map[string]string{"home.title": strings.Repeat("x", 5500<<10)})
	if err := s.PatchUnit(ctx, "0", map[string]json.RawMessage{"strings": copy}); err == nil || !strings.Contains(err.Error(), "总大小已达上限") {
		t.Fatal(err)
	}

	exported, err := s.ExportUnit(ctx)
	if err != nil || len(exported.Styles) != 6 {
		t.Fatal(len(exported.Styles), err)
	}
	target := styleStore(t, false)
	if _, err = target.ImportUnit(ctx, exported, false); err != nil {
		t.Fatal(err)
	}
}

func TestUnitHiddenStoreGroupCannotBeAdjusted(t *testing.T) {
	ctx := context.Background()
	s := styleStore(t, false)
	if err := s.PatchUnit(ctx, "0", map[string]json.RawMessage{
		"default_style": json.RawMessage(`"full"`),
		"layout":        json.RawMessage(`[{"op":"hide","target":"nav.store"}]`),
	}); err != nil {
		t.Fatal(err)
	}
	p, err := s.Profile(ctx, "alice")
	if err != nil || !slices.Contains(p.Hidden, "nav.store") || slices.ContainsFunc(p.Adjustments, func(a Adjustment) bool { return a.ID == "nav.store" }) {
		t.Fatal(p.Hidden, p.Adjustments, err)
	}
	if _, err = s.ApplyLayout(ctx, "alice", []Operation{{Op: "show", Target: "nav.store"}}); err == nil {
		t.Fatal("unit-hidden store group was adjustable")
	}
}

func TestSkinHiddenEntriesMatchActualComposition(t *testing.T) {
	ctx := context.Background()
	s := styleStore(t, false)
	if err := s.PatchUnit(ctx, "0", map[string]json.RawMessage{
		"locks":  json.RawMessage(`{"hidden":["nav.apps"]}`),
		"layout": json.RawMessage(`[{"op":"set","target":"nav.knowledge","title":"单位资料"}]`),
	}); err != nil {
		t.Fatal(err)
	}
	input := PackageInput{Manifest: json.RawMessage(`{"name":"office","kind":"style","version":"1","title":"办公","layout":[{"op":"hide","target":"nav.apps"},{"op":"hide","target":"nav.skills","region":"right"},{"op":"hide","target":"nav.knowledge"},{"op":"hide","target":"settings.models"},{"op":"hide","target":"right.phone"}]}`)}
	preview, err := s.PreviewStyle(ctx, input)
	if err != nil || len(preview.Hidden) != 3 {
		t.Fatal(preview, err)
	}
	want := []SkinHiddenGroup{
		{Region: "nav", Entries: []SkinHiddenEntry{{ID: "nav.knowledge", Title: "单位资料"}}},
		{Region: "right", Entries: []SkinHiddenEntry{{ID: "right.phone", Title: "手机"}}},
	}
	if !reflect.DeepEqual(preview.HiddenGroups, want) {
		t.Fatal(preview.HiddenGroups)
	}
	if err = s.SavePlatform(ctx, "style", input.Manifest, input.Files); err != nil {
		t.Fatal(err)
	}
	state, err := s.UnitOverview(ctx, "alice")
	if err != nil || !slices.ContainsFunc(state.Styles, func(skin SkinSummary) bool {
		return skin.Name == "office" && reflect.DeepEqual(skin.HiddenGroups, want)
	}) {
		t.Fatal(state.Styles, err)
	}
}

func TestPrunedUnitVersionDoesNotNeedAnAttachmentRead(t *testing.T) {
	ctx := context.Background()
	s := styleStore(t, false)
	if err := s.SavePlatform(ctx, "unit", defaultUnitManifest(), nil); err != nil {
		t.Fatal(err)
	}
	snapshot, err := s.compositionMetadata(ctx, s.DB, "alice")
	if err != nil {
		t.Fatal(err)
	}
	for range 20 {
		if err := s.SavePlatform(ctx, "unit", defaultUnitManifest(), nil); err != nil {
			t.Fatal(err)
		}
	}
	if err = s.loadFiles(ctx, s.DB, snapshot); err != nil {
		t.Fatal(err)
	}
}

func TestPlatformPackageSizeMatchesDeliveryRoundTrip(t *testing.T) {
	ctx := context.Background()
	source, target := styleStore(t, false), styleStore(t, false)
	svg := "<svg><desc>" + strings.Repeat("x", MaxPlatformPackageBytes-1024) + "</desc></svg>"
	payload := func(summary string) PackageInput {
		return PackageInput{
			Manifest: json.RawMessage(`{"name":"office","kind":"style","version":"1","title":"办公","preview":"preview.svg","summary":"` + summary + `"}`),
			Files:    map[string]string{"preview.svg": svg},
		}
	}
	// The raw manifest and SVG just fit together, but the stored file map's
	// JSON framing puts the normalized package over the cap.
	over := payload("")
	over.Files["preview.svg"] = "<svg><desc>" + strings.Repeat("x", MaxPlatformPackageBytes-len(over.Manifest)-len("<svg><desc></desc></svg>")) + "</desc></svg>"
	delivery := UnitDelivery{Format: UnitDeliveryFormat, Unit: defaultUnitManifest(), Styles: []PackageInput{over}}
	wantSizeError := func(err error) {
		t.Helper()
		if err == nil || !strings.Contains(err.Error(), "百变包超过 6 MiB") {
			t.Fatalf("expected package size error, got %v", err)
		}
	}
	_, err := source.PreviewStyle(ctx, over)
	wantSizeError(err)
	wantSizeError(source.SavePlatform(ctx, "style", over.Manifest, over.Files))
	for _, dryRun := range []bool{true, false} {
		_, err = source.ImportUnit(ctx, delivery, dryRun)
		wantSizeError(err)
	}

	fits := payload(strings.Repeat(">", 512))
	if _, err = source.PreviewStyle(ctx, fits); err != nil {
		t.Fatal(err)
	}
	if err = source.SavePlatform(ctx, "style", fits.Manifest, fits.Files); err != nil {
		t.Fatal(err)
	}
	exported, err := source.ExportUnit(ctx)
	if err != nil || len(exported.Styles) != 1 {
		t.Fatal(len(exported.Styles), err)
	}
	wire, err := marshalPlatformJSON(exported)
	if err != nil {
		t.Fatal(err)
	}
	exchanged, err := DecodeUnitDelivery(wire)
	if err != nil {
		t.Fatal(err)
	}
	for _, dryRun := range []bool{true, false} {
		if _, err = target.ImportUnit(ctx, exchanged, dryRun); err != nil {
			t.Fatal(err)
		}
	}
	received, err := target.ExportUnit(ctx)
	if err != nil || !slices.Equal(mustJSON(exported.Styles), mustJSON(received.Styles)) {
		t.Fatal("round trip changed the package", err)
	}
}

func TestManifestNullValuesAreRejectedBeforeIgnoring(t *testing.T) {
	ctx := context.Background()
	s := styleStore(t, false)
	for _, fields := range []string{
		`"strings":{"home.title":null}`, `"collections":[null]`,
		`"hooks":{"ChatStart":[{"hooks":[null]}]}`, `"collections":[{"fields":{"status":null}}]`,
	} {
		t.Run(fields, func(t *testing.T) {
			input := PackageInput{Manifest: json.RawMessage(`{"name":"office","kind":"style","version":"1","title":"办公",` + fields + `}`)}
			if _, err := s.PreviewStyle(ctx, input); err == nil {
				t.Error("preview accepted null")
			}
			if err := s.SavePlatform(ctx, "style", input.Manifest, nil); err == nil {
				t.Error("upload accepted null")
			}
			delivery := UnitDelivery{Format: UnitDeliveryFormat, Unit: defaultUnitManifest(), Styles: []PackageInput{input}}
			for _, dryRun := range []bool{true, false} {
				if _, err := s.ImportUnit(ctx, delivery, dryRun); err == nil {
					t.Errorf("import accepted null (dry run: %t)", dryRun)
				}
			}
		})
	}
	badUnit := json.RawMessage(`{"name":"unit","kind":"unit","title":"单位","strings":{"factory.hero.badge":null}}`)
	if _, err := s.ImportUnit(ctx, UnitDelivery{Format: UnitDeliveryFormat, Unit: badUnit}, false); err == nil {
		t.Error("import stored null as empty copy")
	}
	if err := s.PatchUnit(ctx, "", map[string]json.RawMessage{"strings": json.RawMessage(`{"factory.hero.badge":""}`)}); err != nil {
		t.Fatal(err)
	}
	if err := s.PatchUnit(ctx, "", map[string]json.RawMessage{"strings": json.RawMessage("null")}); err != nil {
		t.Fatal("top-level null must still clear the strings table", err)
	}
	p, err := s.Profile(ctx, "alice")
	if err != nil || len(p.Strings) != 0 {
		t.Fatal(p.Strings, err)
	}
}

func TestRawPackageLimitCountsIgnoredManifestFields(t *testing.T) {
	ctx := context.Background()
	s := styleStore(t, false)
	input := PackageInput{Manifest: json.RawMessage(`{"name":"office","kind":"style","version":"1","title":"办公","strings":{"home.title":"` +
		strings.Repeat("x", MaxPlatformPackageBytes) + `"}}`)}
	wantSizeError := func(err error) {
		t.Helper()
		if err == nil || !strings.Contains(err.Error(), "百变包超过 6 MiB") {
			t.Fatalf("expected package size error, got %v", err)
		}
	}
	_, err := s.PreviewStyle(ctx, input)
	wantSizeError(err)
	wantSizeError(s.SavePlatform(ctx, "style", input.Manifest, nil))
	delivery := UnitDelivery{Format: UnitDeliveryFormat, Unit: defaultUnitManifest(), Styles: []PackageInput{input}}
	for _, dryRun := range []bool{true, false} {
		_, err := s.ImportUnit(ctx, delivery, dryRun)
		wantSizeError(err)
	}
}

func TestPlatformSkinAcceptsSVGWithLiteralGreaterThan(t *testing.T) {
	ctx := context.Background()
	s := styleStore(t, false)
	input := PackageInput{
		Manifest: json.RawMessage(`{"name":"office","kind":"style","version":"1","title":"办公","preview":"preview.svg"}`),
		Files:    map[string]string{"preview.svg": "<svg><desc>" + strings.Repeat(">", 1<<20) + "</desc></svg>"},
	}
	if _, err := s.PreviewStyle(ctx, input); err != nil {
		t.Fatal(err)
	}
	if err := s.SavePlatform(ctx, "style", input.Manifest, input.Files); err != nil {
		t.Fatal(err)
	}
	var stored string
	if err := s.DB.QueryRow("SELECT files FROM pack_version WHERE name='office'").Scan(&stored); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(stored, input.Files["preview.svg"]) {
		t.Fatal("stored SVG lost its literal characters")
	}
	exported, err := s.ExportUnit(ctx)
	if err != nil {
		t.Fatal(err)
	}
	target := styleStore(t, false)
	for _, dryRun := range []bool{true, false} {
		if _, err := target.ImportUnit(ctx, exported, dryRun); err != nil {
			t.Fatal(err)
		}
	}
}
