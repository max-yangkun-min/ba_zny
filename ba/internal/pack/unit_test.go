package pack

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"slices"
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
			files := map[string]string{"assets/mark.png": "aW1hZ2U="}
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
			input := UnitDelivery{Format: UnitDeliveryFormat, Unit: json.RawMessage(`{"name":"unit","title":"单位","kind":"unit","default_style":"office","locks":{"hidden":["nav.apps"]},"strings":{"home.title":"你好"},"miniapps":[{"name":"case-desk","open":true}]}`), Styles: []PackageInput{style}, Miniapps: []PackageInput{}}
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
			if err != nil || !slices.Contains(preview.Entries.Added, "nav.apps") || !slices.Contains(preview.Styles.Added, "office") || !slices.Contains(preview.Copy.Added, "home.title") || !slices.Contains(preview.Miniapps.Added, "case-desk") {
				t.Fatal(err, preview)
			}
			invalid := exported
			invalid.Miniapps = []PackageInput{style}
			for _, dryRun := range []bool{false, true} {
				if _, err = target.ImportUnit(ctx, invalid, dryRun); err == nil || err.Error() != "这个文件包含小程序，当前版本还不能导入" {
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
