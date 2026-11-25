package packrecords

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/pack"
	"github.com/blade-hq/blade-agent/ba/internal/packstate"
	"github.com/google/uuid"
	_ "github.com/jackc/pgx/v5/stdlib"
	_ "modernc.org/sqlite"
)

func fixture(t *testing.T, pg bool) (Store, *pack.Store) {
	t.Helper()
	driver, dsn := "sqlite", filepath.Join(t.TempDir(), "records.db")
	if pg {
		driver = "pgx"
		dsn = os.Getenv("PACK_TEST_POSTGRES")
		if dsn == "" {
			t.Skip("set PACK_TEST_POSTGRES")
		}
		admin, err := sql.Open(driver, dsn)
		if err != nil {
			t.Fatal(err)
		}
		schema := "pr_" + strings.ReplaceAll(uuid.NewString(), "-", "")
		if _, err = admin.Exec("CREATE SCHEMA " + schema); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { admin.Exec("DROP SCHEMA " + schema + " CASCADE"); admin.Close() })
		u, err := url.Parse(dsn)
		if err != nil {
			t.Fatal(err)
		}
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
	for _, ddl := range []string{
		`CREATE TABLE user_preferences(user_id TEXT,"key" TEXT,value TEXT,PRIMARY KEY(user_id,"key"))`,
		`CREATE TABLE pack_version(name TEXT,version TEXT,manifest TEXT,files TEXT,digest TEXT,author_user_id TEXT,created_at TEXT,PRIMARY KEY(name,version))`,
		`CREATE TABLE pack_install(user_id TEXT,name TEXT,version TEXT,enabled BOOLEAN,source TEXT,updated_at TEXT,PRIMARY KEY(user_id,name))`,
		`CREATE TABLE pack_record(user_id TEXT,pack TEXT,collection TEXT,id TEXT,data TEXT NOT NULL,rev INTEGER NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(user_id,pack,collection,id))`,
		`CREATE TABLE pack_event(id TEXT PRIMARY KEY,user_id TEXT,pack TEXT,version TEXT,dedupe_key TEXT,type TEXT,payload TEXT,status TEXT,reason TEXT,planned BOOLEAN,created_at TEXT,UNIQUE(user_id,pack,dedupe_key))`,
	} {
		if _, err = db.Exec(ddl); err != nil {
			t.Fatal(err)
		}
	}
	ps, err := pack.New(db, pg, "../../..")
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"cases", "other"} {
		for _, user := range []string{"u", "v"} {
			raw := fmt.Sprintf(`{"name":%q,"version":"1","title":"案件台","collections":[{"name":"cases","title":"案件","fields":{"title":"string","amount":"number","active":"boolean","day":"date","at":"datetime"}}]}`, name)
			if _, err = ps.SaveFixture(context.Background(), user, []byte(raw), nil); err != nil {
				t.Fatal(err)
			}
		}
	}
	return Store{Store: packstate.Store{DB: db, Postgres: pg, Packs: ps}}, ps
}

func TestSharedRecordsIsolationAndChangeEvents(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(fmt.Sprint(pg), func(t *testing.T) {
			s, ps := fixture(t, pg)
			ctx := context.Background()
			data := json.RawMessage(`{"title":"1234","amount":9007199254740993,"active":true,"day":"2026-11-06","at":"2026-11-06T10:00:00Z"}`)
			r, changed, err := s.Upsert(ctx, "u", "cases", "cases", "id", data)
			if err != nil || !changed || r.Rev != 1 {
				t.Fatalf("%+v %v %v", r, changed, err)
			}
			if !strings.Contains(string(r.Data), "9007199254740993") {
				t.Fatal("number rounded")
			}
			_, changed, err = s.Upsert(ctx, "u", "cases", "cases", "id", data)
			if err != nil || changed {
				t.Fatal("unchanged record rewritten")
			}
			items, err := s.Query(ctx, "u", "cases", "cases", json.RawMessage(`{"title":"1234"}`), 100, 0)
			if err != nil || len(items) != 1 {
				t.Fatal(items, err)
			}
			items, err = s.Query(ctx, "u", "cases", "cases", json.RawMessage(`{"title":"\u0031\u0032\u0033\u0034"}`), 100, 0)
			if err != nil || len(items) != 1 {
				t.Fatal("equivalent escaped filter failed", items, err)
			}
			for _, target := range []struct{ user, pack, collection string }{{"v", "cases", "cases"}, {"u", "other", "cases"}} {
				items, err = s.Query(ctx, target.user, target.pack, target.collection, nil, 100, 0)
				if err != nil || len(items) != 0 {
					t.Fatal("cross boundary read", items, err)
				}
				deleted, err := s.Delete(ctx, target.user, target.pack, target.collection, "id")
				if err != nil || deleted {
					t.Fatal("cross boundary delete", deleted, err)
				}
			}
			if _, _, err = s.Upsert(ctx, "u", "cases", "foreign", "id", data); !errors.Is(err, ErrCollection) {
				t.Fatal("undeclared collection", err)
			}
			var n int
			if err = s.DB.QueryRow(`SELECT COUNT(*) FROM pack_event`).Scan(&n); err != nil || n != 1 {
				t.Fatal("change event duplicated", n, err)
			}
			var kind, payload string
			s.DB.QueryRow(`SELECT type,payload FROM pack_event`).Scan(&kind, &payload)
			if kind != "record:cases" || !strings.Contains(payload, "9007199254740993") {
				t.Fatal(kind, payload)
			}
			sources, err := s.Sources(ctx, "u", true)
			if err != nil || len(sources) != 2 || len(sources[0].Tools) != 3 {
				t.Fatal(sources, err)
			}
			if _, err = ps.EnableFixture(ctx, "u", "cases", false); err != nil {
				t.Fatal(err)
			}
			if _, err = s.Query(ctx, "u", "cases", "cases", nil, 100, 0); !errors.Is(err, packstate.ErrUnavailable) {
				t.Fatal("disabled data read", err)
			}
			if _, _, err = s.Upsert(ctx, "u", "cases", "cases", "id", data); !errors.Is(err, packstate.ErrUnavailable) {
				t.Fatal("disabled write", err)
			}
			sources, err = s.Sources(ctx, "u", true)
			if err != nil || len(sources) != 1 {
				t.Fatal("disabled tools remained", sources, err)
			}
			if _, err = ps.EnableFixture(ctx, "u", "cases", true); err != nil {
				t.Fatal(err)
			}
			items, err = s.Query(ctx, "u", "cases", "cases", nil, 100, 0)
			if err != nil || len(items) != 1 {
				t.Fatal("data lost after re-enable", items, err)
			}
			deleted, err := s.Delete(ctx, "u", "cases", "cases", "id")
			if err != nil || !deleted {
				t.Fatal(deleted, err)
			}
			_, _, err = s.Upsert(ctx, "u", "cases", "cases", "id", data)
			if err != nil {
				t.Fatal(err)
			}
			s.DB.QueryRow(`SELECT COUNT(*) FROM pack_event`).Scan(&n)
			if n != 3 {
				t.Fatal("delete/recreate event lost", n)
			}
		})
	}
}

func TestRecordValidationAndAtomicOutbox(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(fmt.Sprint(pg), func(t *testing.T) {
			s, _ := fixture(t, pg)
			ctx := context.Background()
			for _, raw := range []string{`null`, `[]`, `{"unknown":1}`, `{"title":null}`, `{"amount":"12"}`, `{"active":1}`, `{"day":"2026-02-30"}`, `{"at":"2026-11-06"}`} {
				if _, _, err := s.Upsert(ctx, "u", "cases", "cases", "id", json.RawMessage(raw)); !errors.Is(err, ErrInvalid) {
					t.Fatalf("accepted %s: %v", raw, err)
				}
			}
			if _, err := s.DB.Exec(`DROP TABLE pack_event`); err != nil {
				t.Fatal(err)
			}
			if _, _, err := s.Upsert(ctx, "u", "cases", "cases", "id", json.RawMessage(`{"title":"must rollback"}`)); err == nil {
				t.Fatal("missing outbox accepted")
			}
			items, err := s.Query(ctx, "u", "cases", "cases", nil, 100, 0)
			if err != nil || len(items) != 0 {
				t.Fatal("record committed without event", items, err)
			}
		})
	}
}

func TestConcurrentRecordVersionsAndEvents(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(fmt.Sprint(pg), func(t *testing.T) {
			s, _ := fixture(t, pg)
			var wg sync.WaitGroup
			for i := range 12 {
				wg.Go(func() {
					_, _, err := s.Upsert(context.Background(), "u", "cases", "cases", "id", json.RawMessage(fmt.Sprintf(`{"title":%q}`, fmt.Sprint(i))))
					if err != nil {
						t.Error(err)
					}
				})
			}
			wg.Wait()
			items, err := s.Query(context.Background(), "u", "cases", "cases", nil, 100, 0)
			if err != nil || len(items) != 1 || items[0].Rev != 12 {
				t.Fatal(items, err)
			}
			var n int
			s.DB.QueryRow(`SELECT COUNT(*) FROM pack_event`).Scan(&n)
			if n != 12 {
				t.Fatal("concurrent change event lost", n)
			}
		})
	}
}

func openCaseDesk(t *testing.T, ctx context.Context, ps *pack.Store) {
	t.Helper()
	raw, files, err := pack.ImportDirectory("../pack/testdata/case-desk")
	if err != nil {
		t.Fatal(err)
	}
	if err = ps.SavePlatform(ctx, "miniapp", raw, files); err != nil {
		t.Fatal(err)
	}
	if err = ps.SavePlatform(ctx, "unit", []byte(`{"name":"unit","kind":"unit","title":"单位","miniapps":[{"name":"case-desk","open":true}]}`), nil); err != nil {
		t.Fatal(err)
	}
}

func TestMiniappRecordsSurvivePersonalHide(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(fmt.Sprint(pg), func(t *testing.T) {
			s, ps := fixture(t, pg)
			ctx := context.Background()
			openCaseDesk(t, ctx, ps)
			if _, _, err := s.Upsert(ctx, "u", "case-desk", "cases", "id", json.RawMessage(`{"title":"kept"}`)); err != nil {
				t.Fatal(err)
			}
			sources, err := s.Sources(ctx, "u", true)
			if err != nil {
				t.Fatal(err)
			}
			found := false
			for _, source := range sources {
				if source.ID == "pack:case-desk/cases" {
					found = true
				}
			}
			if !found {
				t.Fatal("active miniapp data tools missing")
			}
			if _, err = ps.SetMiniappHidden(ctx, "u", "case-desk", true); err != nil {
				t.Fatal(err)
			}
			if _, err = s.Query(ctx, "u", "case-desk", "cases", nil, 100, 0); !errors.Is(err, packstate.ErrUnavailable) {
				t.Fatal("inactive data remained exposed", err)
			}
			sources, err = s.Sources(ctx, "u", true)
			if err != nil {
				t.Fatal(err)
			}
			for _, source := range sources {
				if source.ID == "pack:case-desk/cases" {
					t.Fatal("inactive miniapp data tool remained")
				}
			}
			if _, err = ps.SetMiniappHidden(ctx, "u", "case-desk", false); err != nil {
				t.Fatal(err)
			}
			records, err := s.Query(ctx, "u", "case-desk", "cases", nil, 100, 0)
			if err != nil || len(records) != 1 || records[0].ID != "id" || records[0].Rev != 1 {
				t.Fatal(err, records)
			}
			if records, err = s.Query(ctx, "other", "case-desk", "cases", nil, 100, 0); err != nil || len(records) != 0 {
				t.Fatal("cross-user miniapp data leaked")
			}
		})
	}
}

func TestClearSimulatedPreservesFormalRecordsAndOtherOwners(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(fmt.Sprint(pg), func(t *testing.T) {
			s, ps := fixture(t, pg)
			ctx := context.Background()
			openCaseDesk(t, ctx, ps)
			for _, user := range []string{"u", "v"} {

				for _, item := range []struct{ id, data string }{{"simulation", `{"case_no":"模拟-001","simulated":true}`}, {"formal", `{"case_no":"正式-001","simulated":false}`}, {"unmarked", `{"case_no":"正式-002"}`}} {
					if _, _, err := s.Upsert(ctx, user, "case-desk", "cases", item.id, json.RawMessage(item.data)); err != nil {
						t.Fatal(err)
					}
				}
			}
			n, err := s.ClearSimulated(ctx, "u", "case-desk", "cases")
			if err != nil || n != 1 {
				t.Fatal(n, err)
			}
			for _, test := range []struct {
				user  string
				count int
			}{{"u", 2}, {"v", 3}} {
				rows, err := s.Query(ctx, test.user, "case-desk", "cases", nil, 100, 0)
				if err != nil || len(rows) != test.count {
					t.Fatal(rows, err)
				}
			}
			if _, err = ps.SetMiniappHidden(ctx, "u", "case-desk", true); err != nil {
				t.Fatal(err)
			}
			if _, err = s.ClearSimulated(ctx, "u", "case-desk", "cases"); !errors.Is(err, packstate.ErrMiniappInactive) {
				t.Fatal(err)
			}
			if _, err = ps.SetMiniappHidden(ctx, "u", "case-desk", false); err != nil {
				t.Fatal(err)
			}
			rows, err := s.Query(ctx, "u", "case-desk", "cases", nil, 100, 0)
			if err != nil || len(rows) != 2 {
				t.Fatal(rows, err)
			}
		})
	}
}

func TestPageRecordsWritePermissionAndIsolation(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(map[bool]string{false: "sqlite", true: "postgres"}[pg], func(t *testing.T) {
			s, ps := fixture(t, pg)
			ctx := t.Context()
			files := map[string]string{"index.html": "<h1>记录</h1>"}
			for _, name := range []string{"notes", "other-notes"} {
				declaration := ""
				if name == "notes" {
					declaration = `,"permissions":["records.write"]`
				}
				raw := fmt.Sprintf(`{"name":%q,"kind":"miniapp","version":"1","title":"记录"%s,"components":[{"id":%q,"kind":"iframe","title":"记录","entry":"index.html","regions":["nav"]}],"collections":[{"name":%q,"title":"记录","fields":{"title":"string"}}]}`, name, declaration, name+".page", name)
				if err := ps.SavePlatform(ctx, "miniapp", []byte(raw), files); err != nil {
					t.Fatal(err)
				}
			}
			write := func(user, name, collection string, data json.RawMessage, want error) {
				t.Helper()
				if _, _, err := s.PageUpsert(ctx, user, name, collection, "one", data); !errors.Is(err, want) {
					t.Fatalf("upsert %s/%s/%s: got %v, want %v", user, name, collection, err, want)
				}
			}
			data := json.RawMessage(`{"title":"hello"}`)
			write("u", "notes", "notes", data, packstate.ErrMiniappInactive)
			if err := ps.PatchUnit(ctx, "0", map[string]json.RawMessage{"miniapps": json.RawMessage(`[{"name":"notes","open":true},{"name":"other-notes","open":true}]`)}); err != nil {
				t.Fatal(err)
			}
			write("u", "other-notes", "other-notes", data, ErrWritePermission)
			write("u", "notes", "other-notes", data, ErrCollection)
			write("u", "notes", "notes", json.RawMessage(`{"title":12}`), ErrInvalid)
			write("u", "notes", "notes", data, nil)
			if rows, err := s.Query(ctx, "v", "notes", "notes", nil, 20, 0); err != nil || len(rows) != 0 {
				t.Fatalf("cross-member read: %v %v", rows, err)
			}
			if deleted, err := s.PageDelete(ctx, "v", "notes", "notes", "one"); err != nil || deleted {
				t.Fatalf("cross-member delete: %v %v", deleted, err)
			}
			if _, err := ps.SetMiniappHidden(ctx, "u", "notes", true); err != nil {
				t.Fatal(err)
			}
			write("u", "notes", "notes", data, packstate.ErrMiniappInactive)
			if _, err := ps.SetMiniappHidden(ctx, "u", "notes", false); err != nil {
				t.Fatal(err)
			}
			if _, err := ps.SetUnitPaused(ctx, true); err != nil {
				t.Fatal(err)
			}
			write("u", "notes", "notes", data, packstate.ErrMiniappInactive)
			if _, err := ps.SetUnitPaused(ctx, false); err != nil {
				t.Fatal(err)
			}
			if deleted, err := s.PageDelete(ctx, "u", "notes", "notes", "one"); err != nil || !deleted {
				t.Fatalf("owner delete: %v %v", deleted, err)
			}
		})
	}
}
