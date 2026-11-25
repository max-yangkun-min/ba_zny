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
			// Administrator order participates in both the base and cache key.
			config := `{"tabs":[{"id":"group-chat","visible":true},{"id":"apps"},{"id":"portal","name":"Portal","url":"https://example.com"},{"id":"connectors"},{"id":"skills"},{"id":"knowledge"},{"id":"factory"}]}`
			if _, e = db.Exec(`INSERT INTO user_preferences(user_id,"key",value) VALUES (`+s.bind(1)+`,`+s.bind(2)+`,`+s.bind(3)+`)`, "__platform__", "nav.runtime_config", config); e != nil {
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
			if !slices.Equal(ids, []string{"nav.group-chat", "nav.apps", "admin-link.portal", "nav.connectors", "nav.skills", "nav.knowledge", "nav.factory"}) {
				t.Fatal("administrator order lost", ids)
			}
			if _, e = s.ApplyLayout(ctx, "carol", []Operation{{Op: "move", Target: "nav.store", Region: "nav", After: "nav.factory"}}); e == nil {
				t.Fatal("personal move accepted")
			}

			restored, e = s.Reset(ctx, "carol")
			if e != nil || restored.Version != configured.Version {
				t.Fatal("reset lost administrator base", e)
			}
			if _, e = db.Exec(`UPDATE user_preferences SET value=`+s.bind(1)+` WHERE user_id=`+s.bind(2), `{"tabs":[{"id":"factory"}]}`, "__platform__"); e != nil {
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
