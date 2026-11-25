package pack

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	_ "github.com/jackc/pgx/v5/stdlib"
	_ "modernc.org/sqlite"
)

func original(t *testing.T) Manifest {
	t.Helper()
	s, e := New(nil, false, "../../..")
	if e != nil {
		t.Fatal(e)
	}
	return s.Original
}
func TestComposition(t *testing.T) {
	o := original(t)
	raw := []byte(`{"name":"clean","version":"1","title":"清爽","new_field":true,"layout":[{"op":"hide","target":"right.browser"},{"op":"hide","target":"fixed.reset"},{"op":"hide","target":"missing"}]}`)
	m, e := Parse(raw, nil, TrustBuiltin)
	if e != nil {
		t.Fatal(e)
	}
	p := Resolve(o, []Package{{Manifest: m, Enabled: true, Source: "user"}})
	if !slices.Contains(p.Hidden, "right.browser") || slices.Contains(p.Hidden, "fixed.reset") || len(p.Warnings) != 3 {
		t.Fatalf("%+v", p)
	}
	again := Resolve(o, []Package{{Manifest: m, Enabled: true, Source: "user"}})
	if p.Version != again.Version {
		t.Fatal("unstable version")
	}
	if p.Version == Resolve(o, nil).Version {
		t.Fatal("unchanged version")
	}
	if len(p.Agent.Hooks) != 0 {
		t.Fatal("layout changed capabilities")
	}
}
func TestValidation(t *testing.T) {
	for _, raw := range []string{`{"name":"x","version":"1","title":"x","layout":[{"op":"delete","target":"right.browser"}]}`, `{"name":"x","version":"1","title":"x","components":[{"id":"right.browser","kind":"iframe","entry":"a.html","regions":["nav"]}]}`, `{"name":"x","version":"1","title":"x","hooks":{"PreToolUse":[{"matcher":"(.*)+","hooks":[]}]}}`} {
		if _, e := Parse([]byte(raw), nil, TrustBuiltin); e == nil {
			t.Fatalf("accepted %s", raw)
		}
	}
}
func TestStore(t *testing.T) {
	for _, driver := range []string{"sqlite", "pgx"} {
		t.Run(driver, func(t *testing.T) {
			dsn := filepath.Join(t.TempDir(), "pack.db")
			if driver == "pgx" {
				dsn = os.Getenv("PACK_TEST_POSTGRES")
				if dsn == "" {
					t.Skip("set PACK_TEST_POSTGRES for PostgreSQL")
				}
			}
			db, e := sql.Open(driver, dsn)
			if e != nil {
				t.Fatal(e)
			}
			defer db.Close()
			if driver == "pgx" {
				schema := fmt.Sprintf("pack_test_%d", os.Getpid())
				db.SetMaxOpenConns(1)
				if _, e = db.Exec("CREATE SCHEMA " + schema); e != nil {
					t.Fatal(e)
				}
				defer db.Exec("DROP SCHEMA " + schema + " CASCADE")
				_, e = db.Exec("SET search_path TO " + schema)
				if e != nil {
					t.Fatal(e)
				}
			}
			for _, q := range []string{`CREATE TABLE user_preferences(user_id TEXT,"key" TEXT,value TEXT,PRIMARY KEY(user_id,"key"))`, `CREATE TABLE pack_version(name TEXT,version TEXT,manifest TEXT,files TEXT,digest TEXT,author_user_id TEXT,created_at TEXT,PRIMARY KEY(name,version))`, `CREATE TABLE pack_install(user_id TEXT,name TEXT,version TEXT,enabled BOOLEAN,source TEXT,updated_at TEXT,PRIMARY KEY(user_id,name),FOREIGN KEY(name,version) REFERENCES pack_version(name,version))`} {
				if _, e = db.Exec(q); e != nil {
					t.Fatal(e)
				}
			}
			s, e := New(db, driver == "pgx", "../../..")
			if e != nil {
				t.Fatal(e)
			}
			// This store-contract test uses an unchanged baseline; concrete clean/full
			// layouts are covered by TestCleanAndFullLayouts.
			cleanStyle := s.Styles["clean"]
			cleanStyle.Manifest.Layout = nil
			s.Styles["clean"] = cleanStyle
			ctx := context.Background()
			before, e := s.Profile(ctx, "alice")
			if e != nil {
				t.Fatal(e)
			}
			raw := []byte(`{"name":"clean","version":"1","title":"清爽","layout":[{"op":"hide","target":"right.browser"}],"hooks":{"ChatStart":[{"hooks":[{"type":"command","command":"printf allowed"}]}]},"persona":"persona.md"}`)
			p, e := s.SaveFixture(ctx, "alice", raw, map[string]string{"persona.md": "Be helpful"})
			if e != nil {
				t.Fatal(e)
			}
			if len(p.Hidden) != 1 || len(p.Agent.Hooks) != 1 || len(p.Agent.Persona) != 1 {
				t.Fatalf("%+v", p)
			}
			other, e := s.Profile(ctx, "bob")
			if e != nil || other.Version != before.Version {
				t.Fatal("cross-user profile leak", e)
			}
			if _, e = s.File(ctx, "bob", "clean", "persona.md"); !errors.Is(e, ErrNotFound) {
				t.Fatal("cross-user files accessible")
			}
			if _, e = s.SaveFixture(ctx, "alice", []byte(`{"name":"clean","version":"1","title":"changed"}`), nil); !errors.Is(e, ErrConflict) {
				t.Fatal(e)
			}
			if _, e = s.EnableFixture(ctx, "bob", "clean", false); !errors.Is(e, ErrNotFound) {
				t.Fatal(e)
			}
			disabled, e := s.EnableFixture(ctx, "alice", "clean", false)
			if e != nil || disabled.Version != before.Version || len(disabled.Agent.Hooks) != 0 {
				t.Fatal("disable did not revoke", e)
			}
			_, e = s.EnableFixture(ctx, "alice", "clean", true)
			if e != nil {
				t.Fatal(e)
			}
			restored, e := s.Reset(ctx, "alice")
			if e != nil || restored.Version != before.Version {
				t.Fatal(e)
			}
			items, e := s.list(ctx, s.DB, "alice", true)
			if e != nil || len(items) != 1 || items[0].Files["persona.md"] != "Be helpful" {
				t.Fatal("reset lost data", e)
			}

			applied, e := s.ApplyLayout(ctx, "alice", []Operation{{Op: "hide", Target: "right.browser"}})
			if e != nil || !slices.Contains(applied.Hidden, "right.browser") {
				t.Fatal(applied, e)
			}
			applied, e = s.ApplyLayout(ctx, "alice", []Operation{{Op: "hide", Target: "right.phone"}})
			if e != nil || len(applied.Hidden) != 2 {
				t.Fatal("patch lost previous adjustment", e)
			}
			var versionsBefore int
			_ = db.QueryRow("SELECT COUNT(*) FROM pack_version").Scan(&versionsBefore)
			for _, ops := range [][]Operation{{{Op: "hide", Target: "missing"}}, {{Op: "hide", Target: "right.files"}, {Op: "hide", Target: "fixed.reset"}}, {{Op: "move", Target: "right.browser", Region: "nav"}}, {{Op: "hide", Target: ""}}} {
				if _, e = s.ApplyLayout(ctx, "alice", ops); e == nil {
					t.Fatal("invalid patch accepted", ops)
				}
				after, e := s.Profile(ctx, "alice")
				if e != nil || after.Version != applied.Version {
					t.Fatal("invalid patch changed profile", e)
				}
			}
			var versionsAfter int
			_ = db.QueryRow("SELECT COUNT(*) FROM pack_version").Scan(&versionsAfter)
			if versionsBefore != versionsAfter {
				t.Fatal("invalid patch wrote an immutable version")
			}
			_, e = s.Reset(ctx, "alice")
			if e != nil {
				t.Fatal(e)
			}
			fresh, e := s.ApplyLayout(ctx, "alice", []Operation{{Op: "hide", Target: "right.plan"}})
			if e != nil || !slices.Equal(fresh.Hidden, []string{"right.plan"}) {
				t.Fatal("reset resurrected old patches", e, fresh.Hidden)
			}
			other, e = s.ApplyLayout(ctx, "bob", []Operation{{Op: "hide", Target: "right.browser"}})
			if e != nil || len(other.Hidden) != 1 {
				t.Fatal("another user's my-layout failed", e)
			}

			// The account's final layer wins even over alphabetically later
			// packages and can address their newly registered components.
			_, e = s.SaveFixture(ctx, "alice", []byte(`{"name":"z-clean","version":"1","title":"Other layout","components":[{"id":"z-clean.page","title":"Board","kind":"iframe","entry":"ui.html","regions":["nav"]}],"layout":[{"op":"add","component":"z-clean.page","region":"nav","after":"nav.connectors"}]}`), map[string]string{"ui.html": "board"})
			if e != nil {
				t.Fatal(e)
			}
			final, e := s.ApplyLayout(ctx, "alice", []Operation{{Op: "show", Target: "right.browser"}, {Op: "hide", Target: "z-clean.page"}})
			if e != nil || slices.Contains(final.Hidden, "right.browser") || !slices.Contains(final.Hidden, "z-clean.page") || len(final.Warnings) > 0 {
				t.Fatal("final layout layer did not win", e, final)
			}
			readBack, e := s.Profile(ctx, "alice")
			if e != nil || final.Version != readBack.Version {
				t.Fatal("write/read composition differs", e)
			}
			if final.Packs[len(final.Packs)-1].Name != "my-layout.clean" {
				t.Fatal("my-layout is not last", final.Packs)
			}
			for _, id := range []string{"nav.home", "nav.chats"} {
				if _, e = s.ApplyLayout(ctx, "alice", []Operation{{Op: "hide", Target: id}}); e == nil {
					t.Fatal("fixed entry accepted", id)
				}
			}
			for _, id := range []string{"fixed.reset", "nav.skills", "right.browser"} {
				name := strings.SplitN(id, ".", 2)[0]
				collision := fmt.Sprintf(`{"name":%q,"version":"collision","title":"Bad","components":[{"id":%q,"kind":"iframe","entry":"ui.html","regions":["nav"]}]}`, name, id)
				if _, e = s.SaveFixture(ctx, "alice", []byte(collision), map[string]string{"ui.html": "bad"}); e == nil {
					t.Fatal("original component collision saved", id)
				}
			}
			// Unit navigation participates in composition and the cache key.
			config := `{"name":"unit","kind":"unit","version":"1","title":"单位",
				"components":[{"id":"unit.portal","kind":"link","title":"Portal","url":"https://example.com","regions":["nav"]}],
				"layout":[
					{"op":"set","target":"nav.factory","title":"智能工厂","open_mode":"panel"},
					{"op":"move","target":"nav.group-chat","region":"nav","first":true},
					{"op":"move","target":"nav.apps","region":"nav","after":"nav.group-chat"},
					{"op":"add","component":"unit.portal","region":"nav","after":"nav.apps"}
				]}`
			if e = s.SavePlatform(ctx, "unit", []byte(config), nil); e != nil {
				t.Fatal(e)
			}
			configured, e := s.Profile(ctx, "carol")
			if e != nil {
				t.Fatal(e)
			}
			ids := []string{}
			for _, c := range configured.Regions["nav"] {
				ids = append(ids, c.ID)
			}
			if !slices.Equal(ids, []string{"nav.group-chat", "nav.apps", "unit.portal", "nav.connectors", "nav.skills", "nav.knowledge", "nav.factory"}) {
				t.Fatal("administrator order lost", ids)
			}
			if _, e = s.ApplyLayout(ctx, "carol", []Operation{{Op: "move", Target: "nav.store", Region: "nav", After: "nav.factory"}}); e == nil {
				t.Fatal("personal move accepted")
			}

			restored, e = s.Reset(ctx, "carol")
			if e != nil || restored.Version != configured.Version {
				t.Fatal("reset lost administrator base", e)
			}
			factory := configured.Regions["nav"][len(ids)-1]
			if factory.ID != "nav.factory" || factory.OpenMode != "panel" || factory.Title != "智能工厂" {
				t.Fatal("unit name or opening mode lost", factory)
			}
			if e = s.PatchUnit(ctx, "1", map[string]json.RawMessage{
				"layout": json.RawMessage(`[{"op":"move","target":"nav.factory","region":"nav","first":true}]`),
			}); e != nil {
				t.Fatal(e)
			}
			updated, e := s.Profile(ctx, "carol")
			if e != nil || updated.Version == restored.Version || updated.Regions["nav"][0].ID != "nav.factory" {
				t.Fatal("administrator update stayed cached", e, updated)
			}
			b, _ := json.Marshal(p)
			t.Log(string(b))
		})
	}
}

func TestAddMoveAndSourceOrder(t *testing.T) {
	o := original(t)
	a, e := Parse([]byte(`{"name":"board","version":"1","title":"案件台","components":[{"id":"board.page","title":"案件台","kind":"iframe","entry":"ui.html","regions":["nav"]}],"layout":[{"op":"add","component":"board.page","region":"nav","after":"nav.connectors"},{"op":"hide","target":"right.browser"}]}`), map[string]string{"ui.html": "<h1>board</h1>"}, TrustBuiltin)
	if e != nil {
		t.Fatal(e)
	}
	b, e := Parse([]byte(`{"name":"clean","version":"1","title":"布局","layout":[{"op":"show","target":"right.browser"},{"op":"move","target":"right.browser","region":"right","after":"right.plan"}]}`), nil, TrustBuiltin)
	if e != nil {
		t.Fatal(e)
	}
	p := Resolve(o, []Package{{Manifest: b, Enabled: true, Source: "user"}, {Manifest: a, Enabled: true, Source: "fixture"}})
	if len(p.Hidden) != 0 || p.Regions["nav"][1].ID != "board.page" || p.Regions["right"][1].ID != "right.browser" {
		t.Fatalf("%+v", p)
	}
}

func TestOriginalComponentIdentityCannotBeOverwritten(t *testing.T) {
	o := original(t)
	for _, id := range []string{"fixed.reset", "fixed.login", "nav.home", "nav.chats", "nav.skills"} {
		m := Manifest{Name: strings.SplitN(id, ".", 2)[0], Version: "bad", Title: "Bad", Components: []Component{{ID: id, Title: "Imposter", Kind: "iframe", Entry: "ui.html", Regions: []string{"nav"}}}, Layout: []Operation{{Op: "hide", Target: id, Region: "nav"}}}
		p := Resolve(o, []Package{{Manifest: m, Source: "user", Enabled: true}})
		if !slices.Contains(p.Warnings, m.Name+": 组件名称已存在，已跳过 ("+id+")") {
			t.Fatal("collision not reported", p)
		}
		for _, cs := range p.Regions {
			for _, c := range cs {
				if c.ID == id && (c.Pack != "" || c.Kind == "iframe" || c.Title == "Imposter") {
					t.Fatal("original identity overwritten", c)
				}
			}
		}
		if id != "nav.skills" && slices.Contains(p.Hidden, id) {
			t.Fatal("reserved marker lost", id)
		}
	}
}

func TestPackEntryValidation(t *testing.T) {
	for _, tc := range []struct {
		name, component string
		ok              bool
	}{
		{"placeholder", `"kind":"link","url":"https://{HOST}:443/oa","regions":["nav"]`, true},
		{"window", `"kind":"link","url":"https://oa.example","open_mode":"window","regions":["nav"]`, true},
		{"panel", `"kind":"link","url":"https://oa.example","open_mode":"panel","regions":["nav"]`, false},
		{"scheme", `"kind":"link","url":"javascript:alert(1)","regions":["nav"]`, false},
		{"host", `"kind":"link","url":"https:///oa","regions":["nav"]`, false},
		{"port", `"kind":"link","url":"https://oa.example:99999","regions":["nav"]`, false},
		{"prefill", `"kind":"action","action":{"type":"new_chat","prompt":"你好"},"regions":["nav","composer","composer.more"]`, true},
		{"send-empty", `"kind":"action","action":{"type":"new_chat","send":true},"regions":["composer"]`, false},
		{"open-native", `"kind":"action","action":{"type":"open","target":"nav.factory"},"regions":["nav"]`, true},
		{"open-foreign", `"kind":"action","action":{"type":"open","target":"another.page"},"regions":["nav"]`, false},
		{"right", `"kind":"action","action":{"type":"new_chat"},"regions":["right"]`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			raw := []byte(`{"name":"unit","kind":"unit","version":"1","title":"工作台","components":[{"id":"unit.entry","title":"入口",` + tc.component + `}]}`)
			if _, err := Parse(raw, nil, TrustPlatform); (err == nil) != tc.ok {
				t.Fatalf("Parse() = %v, want success %v", err, tc.ok)
			}
		})
	}
}

func TestUnitShortcutRejectsOpeningChatsByTag(t *testing.T) {
	raw := []byte(`{"name":"unit","kind":"unit","title":"单位","components":[{"id":"unit.shortcut","kind":"action","title":"打开对话","action":{"type":"open_tag","tag":"work"},"regions":["nav"]}],"layout":[{"op":"add","component":"unit.shortcut","region":"nav"}]}`)
	if _, err := Parse(raw, nil, TrustPlatform); err == nil || !strings.Contains(err.Error(), "不能按标签打开对话") {
		t.Fatalf("expected a readable shortcut validation error, got %v", err)
	}
	stored, err := ReadStoredManifest(raw)
	if err != nil {
		t.Fatal(err)
	}
	profile := Resolve(original(t), []Package{{Manifest: stored, Source: "unit", Enabled: true}})
	if slices.ContainsFunc(profile.Regions["nav"], func(c Component) bool { return c.ID == "unit.shortcut" }) {
		t.Fatal("stored unsupported shortcut appeared in navigation")
	}
}

func TestSidebarBadgeTitleOverrideWarns(t *testing.T) {
	raw := []byte(`{"name":"unit","kind":"unit","version":"1","title":"单位","layout":[{"op":"set","target":"sidebar.version","title":"特别版","icon":"rocket"}]}`)
	manifest, err := Parse(raw, nil, TrustPlatform)
	if err != nil {
		t.Fatal(err)
	}
	if len(manifest.Warnings) != 1 || !strings.Contains(manifest.Warnings[0], "sidebar.version") {
		t.Fatalf("missing badge title warning: %v", manifest.Warnings)
	}
	stored, err := ReadStoredManifest(raw)
	if err != nil || !slices.Equal(stored.Warnings, manifest.Warnings) {
		t.Fatalf("warning lost when reading stored manifest: %v %v", err, stored.Warnings)
	}
}

func TestLegacyLinkIDRequiresUnitLink(t *testing.T) {
	for _, tc := range []struct {
		name, manifest, kind, id string
		trust                    Trust
		allowed                  bool
	}{
		{"unit link", "unit", "unit", "admin-link.办公 系统", TrustPlatform, true},
		{"empty legacy id", "unit", "unit", "admin-link.", TrustPlatform, false},
		{"builtin link", "admin-link", "style", "admin-link.office", TrustBuiltin, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			entry := Component{ID: tc.id, Title: "办公", Kind: "link", URL: "https://oa.example", Regions: []string{"nav"}}
			raw := mustJSON(Manifest{Name: tc.manifest, Kind: tc.kind, Version: "1", Title: "导航", Components: []Component{entry}})
			_, err := Parse(raw, map[string]string{"office.html": "<p>办公</p>"}, tc.trust)
			if (err == nil) != tc.allowed {
				t.Fatalf("Parse() error = %v, allowed = %v", err, tc.allowed)
			}
		})
	}
}

func TestFileModePresentationCannotBeOverridden(t *testing.T) {
	raw := []byte(`{"name":"unit","kind":"unit","version":"1","title":"单位","layout":[{"op":"set","target":"right.files","title":"项目文件","icon":"rocket"}]}`)
	manifest, err := Parse(raw, nil, TrustPlatform)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.ContainsFunc(manifest.Warnings, func(warning string) bool {
		return strings.Contains(warning, "right.files") && strings.Contains(warning, "改名或换图标")
	}) {
		t.Fatalf("file presentation warning missing: %v", manifest.Warnings)
	}
	profile := Resolve(original(t), []Package{{Manifest: manifest, Source: "unit", Enabled: true}})
	for _, component := range profile.Regions["right"] {
		if component.ID == "right.files" {
			if component.TitleOverride || component.Icon != "" {
				t.Fatalf("applied an unsupported file mode override: %+v", component)
			}
			return
		}
	}
	t.Fatal("file modes missing")
}

func TestUnitEntryScopeForUploadsAndStoredPackages(t *testing.T) {
	rename := "不应生效"
	for _, kind := range []string{"style", "miniapp"} {
		t.Run(kind, func(t *testing.T) {
			input := Manifest{
				Kind: kind, Name: "demo", Version: "1", Title: "演示",
				Components: []Component{
					{ID: "demo.link", Kind: "link", URL: "https://portal.example", Regions: []string{"nav"}, Title: "外链"},
					{ID: "demo.action", Kind: "action", Action: &Action{Type: "new_chat"}, Regions: []string{"composer.more"}, Title: "快捷"},
				},
				Layout: []Operation{
					{Op: "set", Target: "nav.factory", Title: &rename},
					{Op: "add", Component: "demo.link", Region: "nav"},
					{Op: "add", Component: "demo.action", Region: "composer.more"},
				},
			}
			files := map[string]string{}
			if kind == "miniapp" {
				input.Components = append(input.Components, Component{ID: "demo.panel", Kind: "iframe", Entry: "panel.html", Regions: []string{"right"}, Title: "面板"})
				files["panel.html"] = "<h1>面板</h1>"
			}
			parsed, err := Parse(mustJSON(input), files, TrustPlatform)
			if err != nil || len(parsed.Layout) != 0 {
				t.Fatalf("layout was not ignored: %+v %v", parsed, err)
			}
			for _, c := range parsed.Components {
				if c.Kind == "link" || c.Kind == "action" {
					t.Fatalf("unit entry survived parsing: %+v", c)
				}
			}
			warnings := strings.Join(parsed.Warnings, "\n")
			if !strings.Contains(warnings, "set") || !strings.Contains(warnings, "components") &&
				(!strings.Contains(warnings, "demo.link") || !strings.Contains(warnings, "demo.action")) {
				t.Fatalf("missing preview warnings: %s", warnings)
			}
			profile := Resolve(original(t), []Package{{Manifest: input, Source: kind, Enabled: true}})
			for _, region := range []string{"nav", "composer.more"} {
				if slices.ContainsFunc(profile.Regions[region], func(c Component) bool {
					return c.Title == rename || c.ID == "demo.link" || c.ID == "demo.action"
				}) {
					t.Fatalf("out-of-scope stored entries reached %s", region)
				}
			}
		})
	}
}
