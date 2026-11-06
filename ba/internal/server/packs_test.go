package server

import (
	"context"
	"database/sql"
	"net/http"
	"path/filepath"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/pack"
)

func TestPackREST(t *testing.T) {
	db, e := sql.Open("sqlite", filepath.Join(t.TempDir(), "db"))
	if e != nil {
		t.Fatal(e)
	}
	defer db.Close()
	for _, q := range []string{`CREATE TABLE IF NOT EXISTS user_preferences(user_id TEXT,"key" TEXT,value TEXT,updated_at TEXT,PRIMARY KEY(user_id,"key"))`, `CREATE TABLE pack_version(name TEXT,version TEXT,manifest TEXT,files TEXT,digest TEXT,author_user_id TEXT,created_at TEXT,PRIMARY KEY(name,version))`, `CREATE TABLE pack_install(user_id TEXT,name TEXT,version TEXT,enabled BOOLEAN,source TEXT,updated_at TEXT,PRIMARY KEY(user_id,name))`} {
		if _, e = db.Exec(q); e != nil {
			t.Fatal(e)
		}
	}
	s, e := pack.New(db, false, "../../..")
	if e != nil {
		t.Fatal(e)
	}
	notifications := 0
	h := &packHandler{store: s, auth: extraAuthClient(t, "alice"), notify: func(_ context.Context, event, room string, p any) error {
		if event != "profile:changed" || room != "user:alice" {
			t.Fatal(event, room)
		}
		notifications++
		return nil
	}}
	res := call(t, h, "POST", packsPath, `{"manifest":{"name":"clean","version":"1","title":"清爽","layout":[{"op":"hide","target":"right.browser"}]} }`, nil)
	if res.Code != 200 {
		t.Fatal(res.Code, res.Body)
	}
	if notifications != 1 {
		t.Fatal("no user notification")
	}
	res = call(t, h, "GET", profilePath, "", nil)
	if res.Code != 200 {
		t.Fatal(res.Body)
	}
	res = call(t, h, "POST", packActionPath, "", map[string]string{"name": "clean", "action": "disable"})
	if res.Code != 200 {
		t.Fatal(res.Body)
	}
	res = call(t, h, "POST", packsPath+"/import", `{"directory":"/etc"}`, nil)
	if res.Code != 403 {
		t.Fatal("non-admin import allowed", res.Code)
	}
	h.auth = rejectingAuthClient(t)
	res = call(t, h, http.MethodGet, profilePath, "", nil)
	if res.Code != 401 {
		t.Fatal("unauthenticated profile allowed", res.Code)
	}
}
