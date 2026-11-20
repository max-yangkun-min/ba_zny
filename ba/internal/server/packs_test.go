package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"path/filepath"
	"strings"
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

func TestStyleREST(t *testing.T) {
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, ddl := range []string{`CREATE TABLE user_preferences(user_id TEXT,"key" TEXT,value TEXT,PRIMARY KEY(user_id,"key"))`, `CREATE TABLE pack_version(name TEXT,version TEXT,manifest TEXT,files TEXT,digest TEXT,author_user_id TEXT,created_at TEXT,PRIMARY KEY(name,version))`, `CREATE TABLE pack_install(user_id TEXT,name TEXT,version TEXT,enabled BOOLEAN,source TEXT,updated_at TEXT,PRIMARY KEY(user_id,name))`} {
		if _, err = db.Exec(ddl); err != nil {
			t.Fatal(err)
		}
	}
	store, err := pack.New(db, false, "../../..")
	if err != nil {
		t.Fatal(err)
	}
	clean := store.Styles["clean"]
	clean.Manifest.Preview = "preview.png"
	clean.Files = map[string]string{"preview.png": "\x89PNG\r\n\x1a\n"}
	store.Styles["clean"] = clean
	notifications := 0
	h := &packHandler{store: store, auth: extraAuthClient(t, "alice"), notify: func(_ context.Context, event, room string, value any) error {
		if event != "profile:changed" || room != "user:alice" {
			t.Fatal(event, room)
		}
		notifications++
		return nil
	}}
	res := call(t, h, "GET", stylesPath, "", nil)
	if res.Code != 200 || !strings.Contains(res.Body.String(), `"current":true`) {
		t.Fatal(res.Code, res.Body)
	}
	before, err := store.Profile(context.Background(), "alice")
	if err != nil {
		t.Fatal(err)
	}
	res = call(t, h, "POST", styleSelectPath, "", map[string]string{"name": "full"})
	if res.Code != 200 {
		t.Fatal(res.Code, res.Body)
	}
	var selected pack.Profile
	if err = json.Unmarshal(res.Body.Bytes(), &selected); err != nil || selected.Style.Name != "full" || selected.Version == before.Version || notifications != 1 {
		t.Fatal(err, selected, notifications)
	}
	res = call(t, h, "GET", styleFilesPath, "", map[string]string{"name": "clean", "path": "preview.png"})
	if res.Code != 200 || res.Header().Get("Content-Type") != "image/png" || res.Body.String() != clean.Files["preview.png"] {
		t.Fatal(res.Code, res.Header(), res.Body)
	}
	for _, path := range []string{"../original/pack.json", "/etc/passwd", "missing.png"} {
		res = call(t, h, "GET", styleFilesPath, "", map[string]string{"name": "clean", "path": path})
		if res.Code != 404 {
			t.Fatal(path, res.Code, res.Body)
		}
	}
	res = call(t, h, "POST", styleSelectPath, "", map[string]string{"name": "missing"})
	if res.Code != 404 || notifications != 1 {
		t.Fatal(res.Code, notifications)
	}
	for _, path := range []string{stylesPath + "/reset", packsPath + "/reset"} {
		res = call(t, h, "POST", path, "", nil)
		if res.Code != 200 || !strings.Contains(res.Body.String(), `"name":"clean"`) {
			t.Fatal(res.Code, res.Body)
		}
	}
	if notifications != 3 {
		t.Fatal(notifications)
	}
	h.auth = rejectingAuthClient(t)
	for _, request := range []struct{ method, path string }{{"GET", stylesPath}, {"POST", styleSelectPath}, {"POST", stylesPath + "/reset"}, {"GET", styleFilesPath}} {
		res = call(t, h, request.method, request.path, "", map[string]string{"name": "full", "path": "preview.png"})
		if res.Code != 401 {
			t.Fatal(request, res.Code)
		}
	}
}
