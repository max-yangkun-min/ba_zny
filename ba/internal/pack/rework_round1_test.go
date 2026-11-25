package pack

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
)

func TestRound1PlatformDelivery(t *testing.T) {
	t.Run("sqlite", func(t *testing.T) { testRound1PlatformDelivery(t, false) })
	t.Run("postgres", func(t *testing.T) { testRound1PlatformDelivery(t, true) })
}

func testRound1PlatformDelivery(t *testing.T, postgres bool) {
	ctx := context.Background()
	input := PackageInput{
		Manifest: json.RawMessage(`{"kind":"miniapp","name":"todo","version":"1","title":"待办助手","components":[{"id":"todo.panel","kind":"iframe","title":"待办","regions":["right"],"entry":"ui/page.html"}],"triggers":[{"id":"due","on":"date.due","function":"due.js","deliver":{"session_title":"提醒","busy":"queue","missing":"create"}}]}`),
		Files:    map[string]string{"ui/page.html": "<p>待办</p>", "due.js": "// Reminder fixture"},
	}
	style := json.RawMessage(`{"kind":"style","name":"todo","version":"1","title":"精简办公"}`)
	saveApp := func(t *testing.T, s *Store) {
		t.Helper()
		if err := s.SavePlatform(ctx, "miniapp", input.Manifest, input.Files); err != nil {
			t.Fatal(err)
		}
	}

	t.Run("unit settings require an installed miniapp", func(t *testing.T) {
		s := styleStore(t, postgres)
		fields := map[string]json.RawMessage{"miniapps": json.RawMessage(`[{"name":"todo","open":true}]`)}
		if err := s.PatchUnit(ctx, "0", fields); err == nil || !strings.Contains(err.Error(), "todo") {
			t.Fatalf("missing miniapp accepted: %v", err)
		}
		saveApp(t, s)
		if err := s.PatchUnit(ctx, "0", fields); err != nil {
			t.Fatal(err)
		}
		delivery, err := s.ExportUnit(ctx)
		if err != nil {
			t.Fatal(err)
		}
		delivery.Miniapps = nil
		if _, err := s.ImportUnit(ctx, delivery, true); err == nil || !strings.Contains(err.Error(), "todo") {
			t.Fatalf("import referenced a miniapp that would be removed: %v", err)
		}
	})

	t.Run("preview and save agree about occupied names", func(t *testing.T) {
		withStyle := styleStore(t, postgres)
		if err := withStyle.SavePlatform(ctx, "style", style, nil); err != nil {
			t.Fatal(err)
		}
		_, previewErr := withStyle.PreviewMiniapp(ctx, input)
		saveErr := withStyle.SavePlatform(ctx, "miniapp", input.Manifest, input.Files)
		if previewErr == nil || saveErr == nil || previewErr.Error() != saveErr.Error() {
			t.Fatalf("miniapp preview: %v, save: %v", previewErr, saveErr)
		}
		withApp := styleStore(t, postgres)
		saveApp(t, withApp)
		_, previewErr = withApp.PreviewStyle(ctx, PackageInput{Manifest: style})
		saveErr = withApp.SavePlatform(ctx, "style", style, nil)
		if previewErr == nil || saveErr == nil || previewErr.Error() != saveErr.Error() {
			t.Fatalf("skin preview: %v, save: %v", previewErr, saveErr)
		}
	})

	t.Run("formatting does not publish new versions", func(t *testing.T) {
		s := styleStore(t, postgres)
		saveApp(t, s)
		if err := s.PatchUnit(ctx, "0", map[string]json.RawMessage{
			"miniapps": json.RawMessage(`[{"name":"todo","open":true}]`),
		}); err != nil {
			t.Fatal(err)
		}
		delivery, err := s.ExportUnit(ctx)
		if err != nil {
			t.Fatal(err)
		}
		for _, raw := range []*json.RawMessage{&delivery.Unit, &delivery.Miniapps[0].Manifest} {
			var value map[string]any
			if err := json.Unmarshal(*raw, &value); err != nil {
				t.Fatal(err)
			}
			*raw, err = json.MarshalIndent(value, "", "  ")
			if err != nil {
				t.Fatal(err)
			}
		}
		preview, err := s.ImportUnit(ctx, delivery, true)
		if err != nil || len(preview.Miniapps.Changed) != 0 {
			t.Fatalf("formatting reported a change: %+v, %v", preview, err)
		}
		if _, err := s.ImportUnit(ctx, delivery, false); err != nil {
			t.Fatal(err)
		}
		app, _, err := s.platformInstall(ctx, s.DB, "todo", "miniapp")
		if err != nil || app.Manifest.Version != "1" {
			t.Fatalf("miniapp version = %q, %v", app.Manifest.Version, err)
		}
		unit, err := s.unitInstall(ctx, s.DB)
		if err != nil || unit.Manifest.Version != "1" {
			t.Fatalf("unit version = %q, %v", unit.Manifest.Version, err)
		}
		delivery.Miniapps[0].Files["ui/page.html"] = "<p>待办已更新</p>"
		preview, err = s.ImportUnit(ctx, delivery, false)
		if err != nil || len(preview.Miniapps.Changed) != 1 || preview.Miniapps.Changed[0] != "todo" {
			t.Fatalf("file change not reported: %+v, %v", preview, err)
		}
		app, _, err = s.platformInstall(ctx, s.DB, "todo", "miniapp")
		if err != nil || app.Manifest.Version != "2" || app.Files["ui/page.html"] != "<p>待办已更新</p>" {
			t.Fatalf("changed app was not published: %+v, %v", app, err)
		}
	})

	t.Run("platform uploads cannot use built-in names", func(t *testing.T) {
		s := styleStore(t, postgres)
		for _, name := range []string{"original", "full", "roundtable"} {
			st := json.RawMessage(strings.ReplaceAll(string(style), "todo", name))
			app := json.RawMessage(strings.ReplaceAll(string(input.Manifest), "todo", name))
			if _, err := s.PreviewStyle(ctx, PackageInput{Manifest: st}); err == nil {
				t.Errorf("skin preview accepted %q", name)
			}
			if _, err := s.PreviewMiniapp(ctx, PackageInput{app, input.Files}); err == nil {
				t.Errorf("miniapp preview accepted %q", name)
			}
		}
		if _, err := Parse([]byte(`{"kind":"miniapp","name":"original","version":"1","title":"保留名"}`), nil, TrustPlatform); err == nil {
			t.Error("an upload used the built-in original parser exception")
		}
	})
}
