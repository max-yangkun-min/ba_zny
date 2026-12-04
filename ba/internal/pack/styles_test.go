package pack

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/google/uuid"
)

func styleStore(t testing.TB, pg bool) *Store {
	t.Helper()
	driver, dsn := "sqlite", filepath.Join(t.TempDir(), "db")
	if pg {
		driver, dsn = "pgx", os.Getenv("PACK_TEST_POSTGRES")
		if dsn == "" {
			t.Skip("set PACK_TEST_POSTGRES")
		}
		admin, err := sql.Open(driver, dsn)
		if err != nil {
			t.Fatal(err)
		}
		schema := "style_" + uuid.NewString()[:8]
		if _, err = admin.Exec("CREATE SCHEMA " + schema); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { admin.Exec("DROP SCHEMA " + schema + " CASCADE"); admin.Close() })
		u, _ := url.Parse(dsn)
		q := u.Query()
		q.Set("search_path", schema)
		u.RawQuery = q.Encode()
		dsn = u.String()
	}
	db, err := sql.Open(driver, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	if !pg {
		db.SetMaxOpenConns(1)
	}
	for _, ddl := range []string{`CREATE TABLE users(id TEXT PRIMARY KEY)`,
		`CREATE TABLE IF NOT EXISTS plugin_configuration(org_id TEXT,owner_id TEXT,plugin_id TEXT,scope TEXT,ciphertext TEXT,revision BIGINT,status TEXT,PRIMARY KEY(org_id,owner_id,plugin_id,scope))`, `CREATE TABLE user_preferences(user_id TEXT,"key" TEXT,value TEXT,updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(user_id,"key"))`, `CREATE TABLE pack_version(name TEXT,version TEXT,manifest TEXT,files TEXT,digest TEXT,author_user_id TEXT,created_at TEXT,PRIMARY KEY(name,version))`, `CREATE TABLE pack_install(user_id TEXT,name TEXT,version TEXT,enabled BOOLEAN,source TEXT,updated_at TEXT,PRIMARY KEY(user_id,name))`} {
		if _, err = db.Exec(ddl); err != nil {
			t.Fatal(err)
		}
	}
	s, err := New(db, pg, "../../..")
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func TestStyleSelectionAndComposition(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(map[bool]string{false: "sqlite", true: "postgres"}[pg], func(t *testing.T) {
			s := styleStore(t, pg)
			ctx := context.Background()
			initial, err := s.Profile(ctx, "alice")
			if err != nil || initial.Style.Name != "full" {
				t.Fatal(err, initial)
			}
			s.Styles["business"] = Package{Source: "builtin", Enabled: true, Manifest: Manifest{Name: "business", Kind: "style", Version: "1", Title: "业务台", Appearance: &Appearance{"win98", "lite"}, Layout: []Operation{{Op: "hide", Target: "right.browser"}}}}
			selected, err := s.SelectStyle(ctx, "alice", "business")
			if err != nil || selected.Style.Name != "business" || selected.Version == initial.Version || selected.Appearance.Theme != "win98" || len(selected.Agent.Hooks) != 0 || len(selected.Agent.Persona) != 0 {
				t.Fatal(err, selected)
			}
			if _, err = s.ApplyLayout(ctx, "alice", []Operation{{Op: "hide", Target: "right.phone"}}); err != nil {
				t.Fatal(err)
			}
			away, err := s.SelectStyle(ctx, "alice", "full")
			if err != nil || len(away.Hidden) != 0 || len(away.Agent.Hooks) != 0 || len(away.Agent.Persona) != 0 {
				t.Fatal(err, away)
			}
			if _, err = s.SelectStyle(ctx, "alice", "clean"); err != nil {
				t.Fatal(err)
			}
			// A fresh Store reads the persisted account choice, without browser/session state.
			second, err := New(s.DB, pg, "../../..")
			if err != nil {
				t.Fatal(err)
			}
			persisted, err := second.Profile(ctx, "alice")
			if err != nil || persisted.Style.Name != "clean" {
				t.Fatal(err, persisted)
			}
			other, err := s.Profile(ctx, "bob")
			if err != nil || other.Style.Name != "full" {
				t.Fatal(err, other)
			}
			back, err := s.SelectStyle(ctx, "alice", "business")
			if err != nil || !slices.Contains(back.Hidden, "right.phone") {
				t.Fatal(err, back)
			}
			repeat, err := s.Profile(ctx, "alice")
			if err != nil || repeat.Version != back.Version {
				t.Fatal("unstable version", err)
			}
			if _, err = s.SelectStyle(ctx, "alice", "missing"); !errors.Is(err, ErrNotFound) {
				t.Fatal(err)
			}
			// Escape clears the default layout and development imports while preserving other layouts.
			if _, err = s.SelectStyle(ctx, "alice", "full"); err != nil {
				t.Fatal(err)
			}
			if _, err = s.ApplyLayout(ctx, "alice", []Operation{{Op: "hide", Target: "right.files"}}); err != nil {
				t.Fatal(err)
			}
			reset, err := s.Reset(ctx, "alice")
			if err != nil || reset.Version != initial.Version {
				t.Fatal(err, reset)
			}
			back, err = s.SelectStyle(ctx, "alice", "business")
			if err != nil || !slices.Contains(back.Hidden, "right.phone") {
				t.Fatal(err, back)
			}
			var count int
			if err = s.DB.QueryRow(`SELECT COUNT(*) FROM pack_version WHERE name='business'`).Scan(&count); err != nil || count != 0 {
				t.Fatal("builtin persisted as release", err, count)
			}
		})
	}
}

func TestConcurrentStyleSelectionReturnsOwnProfile(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(map[bool]string{false: "sqlite", true: "postgres"}[pg], func(t *testing.T) {
			a := styleStore(t, pg)
			b, err := New(a.DB, pg, "../../..")
			if err != nil {
				t.Fatal(err)
			}
			start := make(chan struct{})
			results := make(chan error, 2)
			for _, item := range []struct {
				store *Store
				name  string
			}{{a, "full"}, {b, "clean"}} {
				go func() {
					<-start
					p, err := item.store.SelectStyle(context.Background(), "alice", item.name)
					if err == nil && p.Style.Name != item.name {
						err = fmt.Errorf("selected %s, returned %s", item.name, p.Style.Name)
					}
					results <- err
				}()
			}
			close(start)
			for range 2 {
				if err = <-results; err != nil {
					t.Fatal(err)
				}
			}
			left, err := a.Profile(context.Background(), "alice")
			if err != nil {
				t.Fatal(err)
			}
			right, err := b.Profile(context.Background(), "alice")
			if err != nil || right.Version != left.Version {
				t.Fatal("cross-store cache stale", err, left, right)
			}
		})
	}
}

func TestUnavailableStyleUsesFull(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(fmt.Sprint(pg), func(t *testing.T) {
			s := styleStore(t, pg)
			ctx := context.Background()
			if _, err := s.DB.Exec(`INSERT INTO user_preferences(user_id,"key",value) VALUES ('alice','style.current','retired')`); err != nil {
				t.Fatal(err)
			}
			p, err := s.Profile(ctx, "alice")
			if err != nil || p.Style.Name != "full" || len(p.Warnings) != 1 || !strings.Contains(p.Warnings[0], "已使用完整版 (retired)") {
				t.Fatal(err, p)
			}
			items, err := s.ListStyles(ctx, "alice")
			if err != nil {
				t.Fatal(err)
			}
			for _, item := range items.Items {
				if item.Current != (item.Name == "full") {
					t.Fatal(items)
				}
			}
			current, err := s.CurrentStyle(ctx, s.DB, "alice")
			if err != nil || current != "full" {
				t.Fatal(current, err)
			}
			repeat, err := s.Profile(ctx, "alice")
			if err != nil || repeat.Version != p.Version {
				t.Fatal("unstable fallback", err)
			}
			reset, err := s.Reset(ctx, "alice")
			if err != nil || reset.Style.Name != "full" || len(reset.Warnings) != 0 {
				t.Fatal(err, reset)
			}
		})
	}
}

func TestLegacyLayoutOnlyAppliesLastInFull(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(fmt.Sprint(pg), func(t *testing.T) {
			s := styleStore(t, pg)
			ctx := context.Background()
			// These two installs predate styles; the upgrade's full preference is added afterwards.
			// Seed the immutable pre-upgrade release directly: new writes no longer allow move.
			raw := []byte(`{"name":"my-layout","title":"原有布局","version":"old","layout":[{"op":"hide","target":"right.browser"},{"op":"move","target":"right.files","region":"right","after":"right.phone"}]}`)
			manifest, err := Parse(raw, nil, TrustBuiltin)
			if err != nil {
				t.Fatal(err)
			}
			if err = s.write(ctx, "alice", func(q queryer) error {
				return s.save(ctx, q, "alice", "user", manifest, raw, []byte(`{}`), "legacy", "old")
			}); err != nil {
				t.Fatal(err)
			}

			if _, err := s.SaveFixture(ctx, "alice", []byte(`{"name":"z-later","title":"开发扩展","version":"1","layout":[{"op":"show","target":"right.browser"}]}`), nil); err != nil {
				t.Fatal(err)
			}
			if _, err := s.DB.Exec(`INSERT INTO user_preferences(user_id,"key",value) VALUES ('alice','style.current','full') ON CONFLICT(user_id,"key") DO NOTHING`); err != nil {
				t.Fatal(err)
			}
			full, err := s.Profile(ctx, "alice")
			if err != nil || !slices.Contains(full.Hidden, "right.browser") || full.Packs[len(full.Packs)-1].Name != "my-layout.full" {
				t.Fatal(err, full)
			}
			if at := slices.IndexFunc(full.Regions["right"], func(c Component) bool { return c.ID == "right.phone" }); at < 0 || full.Regions["right"][at+1].ID != "right.files" {
				t.Fatal("legacy move lost", full.Regions["right"])
			}
			clean, err := s.SelectStyle(ctx, "alice", "clean")
			if err != nil || slices.Contains(clean.Hidden, "right.browser") {
				t.Fatal("legacy layout leaked into clean", err, clean)
			}
			if _, err = s.SelectStyle(ctx, "alice", "full"); err != nil {
				t.Fatal(err)
			}
			// A new full adjustment supersedes the mapped legacy release without duplicate application.
			updated, err := s.ApplyLayout(ctx, "alice", []Operation{{Op: "show", Target: "right.browser"}})
			if err != nil || slices.Contains(updated.Hidden, "right.browser") {
				t.Fatal(err, updated)
			}
			again, err := s.Profile(ctx, "alice")
			if err != nil || again.Version != updated.Version {
				t.Fatal(err, again)
			}
			var legacyCount int
			if err = s.DB.QueryRow(`SELECT COUNT(*) FROM pack_version WHERE name='my-layout' AND version='old'`).Scan(&legacyCount); err != nil || legacyCount != 1 {
				t.Fatal("legacy release rewritten", err, legacyCount)
			}
			reset, err := s.Reset(ctx, "alice")
			if err != nil || slices.Contains(reset.Hidden, "right.browser") {
				t.Fatal(err, reset)
			}
			installs, err := s.list(ctx, s.DB, "alice", true)
			if err != nil {
				t.Fatal(err)
			}
			for _, p := range installs {
				if p.Enabled && !strings.HasPrefix(p.Manifest.Name, "my-layout.") && p.Manifest.Name != "my-layout" {
					t.Fatal("reset left import enabled", p)
				}
			}
			if _, err = s.SelectStyle(ctx, "alice", "full"); err != nil {
				t.Fatal(err)
			}
			after, err := s.Profile(ctx, "alice")
			if err != nil || len(after.Hidden) != 0 {
				t.Fatal("reset revived old full layout", err, after)
			}
		})
	}
}

func TestLegacyLayoutAddSurvivesNewAdjustment(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(fmt.Sprint(pg), func(t *testing.T) {
			s := styleStore(t, pg)
			ctx := context.Background()
			raw := []byte(`{"name":"my-layout","title":"一期布局","version":"1","layout":[{"op":"add","component":"right.browser","region":"right","first":true}]}`)
			m := Manifest{Name: "my-layout", Version: "1"}
			if err := s.write(ctx, "alice", func(q queryer) error {
				return s.save(ctx, q, "alice", "user", m, raw, []byte("{}"), "legacy-add", "old")
			}); err != nil {
				t.Fatal(err)
			}
			if _, err := s.SelectStyle(ctx, "alice", "full"); err != nil {
				t.Fatal(err)
			}
			next, err := s.ApplyLayout(ctx, "alice", []Operation{{Op: "hide", Target: "right.phone"}})
			if err != nil || !slices.Contains(next.Hidden, "right.phone") || next.Regions["right"][0].ID != "right.browser" {
				t.Fatal(err, next)
			}
			if err := s.SavePlatform(ctx, "unit", []byte(`{"name":"unit","kind":"unit","title":"单位","version":"1","locks":{"hidden":["right.browser"]}}`), nil); err != nil {
				t.Fatal(err)
			}
			next, err = s.Profile(ctx, "alice")
			if err != nil || !slices.Contains(next.Hidden, "right.browser") {
				t.Fatal(err, next)
			}
			rows, err := s.list(ctx, s.DB, "alice", true)
			if err != nil || !slices.ContainsFunc(rows, func(p Package) bool {
				return p.Manifest.Name == "my-layout.full" && len(p.Manifest.Layout) == 2 && p.Manifest.Layout[0].Op == "add" && p.Manifest.Layout[0].First
			}) {
				t.Fatal(err, rows)
			}
		})
	}
}
