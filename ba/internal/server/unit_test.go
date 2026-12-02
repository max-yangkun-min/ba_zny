package server

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/pack"
	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
)

func testUnitHandler(t *testing.T) *unitHandler {
	t.Helper()
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	for _, ddl := range []string{
		`CREATE TABLE IF NOT EXISTS plugin_configuration(org_id TEXT,owner_id TEXT,plugin_id TEXT,scope TEXT,ciphertext TEXT,revision BIGINT,status TEXT,PRIMARY KEY(org_id,owner_id,plugin_id,scope))`, `CREATE TABLE user_preferences(user_id TEXT,"key" TEXT,value TEXT,PRIMARY KEY(user_id,"key"))`,
		`CREATE TABLE pack_version(name TEXT,version TEXT,manifest TEXT,files TEXT,digest TEXT,author_user_id TEXT,created_at TEXT,PRIMARY KEY(name,version))`,
		`CREATE TABLE pack_install(user_id TEXT,name TEXT,version TEXT,enabled BOOLEAN,source TEXT,updated_at TEXT,PRIMARY KEY(user_id,name))`,
		`CREATE TABLE users(id TEXT PRIMARY KEY)`,
		`CREATE TABLE user_admins(user_id TEXT PRIMARY KEY,source TEXT)`,
	} {
		if _, err = db.Exec(ddl); err != nil {
			t.Fatal(err)
		}
	}
	s, err := pack.New(db, false, "../../..")
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("BLADE_ADMIN_USER_IDS", "")
	t.Setenv("BLADE_ADMIN_EMAILS", "")
	return &unitHandler{store: s, auth: extraAuthClient(t, "alice"), admin: &sessionConsoleHandler{
		database: db,
		identity: func(_ context.Context, r *http.Request) (string, *bladeauth.Claims, error) {
			return "alice", &bladeauth.Claims{Role: r.Header.Get("X-Test-Role")}, nil
		},
	}}
}

func TestUnitRESTAuthorizationAndCommittedNotification(t *testing.T) {
	h := testUnitHandler(t)
	const good = `{"format":"blade-unit/1","unit":{"name":"unit","kind":"unit","title":"单位 <研发>"},"styles":[],"miniapps":[]}`
	for _, path := range []string{unitPath + "/import", unitPath + "/pause", unitPath + "/resume"} {
		if rr := call(t, h, http.MethodPost, path, good, nil); rr.Code != http.StatusForbidden {
			t.Fatal(path, rr.Code, rr.Body)
		}
	}
	if rr := call(t, h, http.MethodPatch, unitPath, `{"default_style":"full"}`, nil); rr.Code != http.StatusForbidden {
		t.Fatal(rr.Code, rr.Body)
	}
	var count int
	h.broadcast = func(ctx context.Context, event string, payload any) error {
		count++
		if event != "profile:changed" || !reflect.DeepEqual(payload, map[string]string{"scope": "unit"}) {
			t.Fatal(event, payload)
		}
		for _, user := range []string{"alice", "bob"} {
			profile, err := h.store.Profile(ctx, user)
			if err != nil || len(profile.Packs) < 2 || profile.Packs[0].Name != "unit" {
				t.Fatal(user, err, profile)
			}
		}
		return nil
	}
	h.admin.identity = func(context.Context, *http.Request) (string, *bladeauth.Claims, error) {
		return "alice", &bladeauth.Claims{Role: "admin"}, nil
	}
	if rr := call(t, h, http.MethodGet, unitPath, "", nil); rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"version":"0"`) {
		t.Fatal(rr.Code, rr.Body)
	}
	if rr := call(t, h, http.MethodPost, unitPath+"/import", good, nil); rr.Code != http.StatusOK {
		t.Fatal(rr.Code, rr.Body)
	}
	if rr := call(t, h, http.MethodPost, unitPath+"/import", strings.Replace(good, `"kind":"unit"`, `"kind":"style"`, 1), nil); rr.Code != http.StatusBadRequest {
		t.Fatal(rr.Code, rr.Body)
	}
	if count != 1 {
		t.Fatal(count)
	}
	if rr := call(t, h, http.MethodGet, unitPath+"/export", "", nil); rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"format":"blade-unit/1"`) || !strings.Contains(rr.Body.String(), `"title":"单位 <研发>"`) {
		t.Fatal(rr.Code, rr.Body)
	}
}

func TestStyleUploadPreviewAndUnitAuthorization(t *testing.T) {
	h := testUnitHandler(t)
	const upload = `{"manifest":{"name":"shared","kind":"style","version":"1","title":"单位皮肤","landing":"nav.apps","appearance":{"theme":"win98","detail":"lite"},"layout":[{"op":"hide","target":"nav.factory"}]}}`
	table := cloneRoutes(routes)
	bindUnitRoutes(table, h)
	router := routerWithSessionAdmission(table, nil, false)
	send := func(method, path, body string) *httptest.ResponseRecorder {
		request := httptest.NewRequest(method, path, strings.NewReader(body))
		response := httptest.NewRecorder()
		router.ServeHTTP(response, request)
		return response
	}
	for _, tc := range []struct{ method, path, body string }{
		{"POST", adminStylesPath, upload}, {"POST", adminStylesPath + "?dry_run=1", upload}, {"DELETE", adminStylesPath + "/shared", ""},
	} {
		if rr := send(tc.method, tc.path, tc.body); rr.Code != http.StatusForbidden {
			t.Fatal(tc, rr.Code, rr.Body)
		}
	}
	h.admin.identity = func(context.Context, *http.Request) (string, *bladeauth.Claims, error) {
		return "alice", &bladeauth.Claims{Role: "admin"}, nil
	}
	var broadcasts int
	h.broadcast = func(context.Context, string, any) error { broadcasts++; return nil }
	if result := send("POST", adminStylesPath+"?dry_run=1", upload); result.Code != 200 || !strings.Contains(result.Body.String(), "landing") || !strings.Contains(result.Body.String(), "win98") || broadcasts != 0 {
		t.Fatal(result.Code, result.Body, broadcasts)
	}
	if result := send("GET", unitPath, ""); result.Code != 200 || strings.Contains(result.Body.String(), "shared") {
		t.Fatal(result.Code, result.Body)
	}
	for _, tc := range []struct{ method, path, body string }{
		{"POST", adminStylesPath, upload},
		{"PATCH", unitPath, `{"default_style":"shared","locks":{"style":true}}`},
	} {
		if rr := send(tc.method, tc.path, tc.body); rr.Code != http.StatusOK {
			t.Fatal(tc, rr.Code, rr.Body)
		}
	}
	user := &packHandler{store: h.store, auth: h.auth}
	got := call(t, user, "POST", "/api/styles/full/select", "", map[string]string{"name": "full"})
	if got.Code != http.StatusConflict || !strings.Contains(got.Body.String(), "本单位已统一皮肤") {
		t.Fatal(got.Code, got.Body)
	}
	got = call(t, user, "GET", stylesPath, "", nil)
	if got.Code != http.StatusOK || !strings.Contains(got.Body.String(), `"locked":true`) || strings.Contains(got.Body.String(), `"name":"full"`) {
		t.Fatal(got.Code, got.Body)
	}
	if rr := send(http.MethodDelete, adminStylesPath+"/shared", ""); rr.Code != http.StatusOK {
		t.Fatal(rr.Code, rr.Body)
	}
}

func TestRepeatedPlatformActionsDoNotBroadcast(t *testing.T) {
	h := testUnitHandler(t)
	h.admin.identity = func(context.Context, *http.Request) (string, *bladeauth.Claims, error) {
		return "alice", &bladeauth.Claims{Role: "admin"}, nil
	}
	table := cloneRoutes(routes)
	bindUnitRoutes(table, h)
	router := routerWithSessionAdmission(table, nil, false)
	var count int
	h.broadcast = func(context.Context, string, any) error { count++; return nil }
	for _, tc := range []struct {
		path, body string
		count      int
	}{
		{unitPath + "/resume", "", 0},
		{unitPath + "/pause", "", 1},
		{unitPath + "/pause", "", 1},
		{unitPath + "/resume", "", 2},
		{unitPath + "/resume", "", 2},
	} {
		result := call(t, router, http.MethodPost, tc.path, tc.body, nil)
		if result.Code != http.StatusOK || count != tc.count {
			t.Fatal(tc, result.Code, result.Body, count)
		}
	}
}

func TestUnitImportRejectsDuplicateEnvelopeKeys(t *testing.T) {
	h := testUnitHandler(t)
	h.admin.identity = func(context.Context, *http.Request) (string, *bladeauth.Claims, error) {
		return "alice", &bladeauth.Claims{Role: "admin"}, nil
	}
	result := call(t, h, http.MethodPost, unitPath+"/import", `{"format":"blade-unit/1","unit":{"name":"unit","kind":"unit","title":"单位"},"styles":[],"Miniapps":[{}],"miniapps":[]}`, nil)
	if result.Code != 400 || !strings.Contains(result.Body.String(), "重复字段") {
		t.Fatal(result.Code, result.Body)
	}
	var count int
	if err := h.store.DB.QueryRow("SELECT count(*) FROM pack_install").Scan(&count); err != nil || count != 0 {
		t.Fatal(count, err)
	}
}

func TestStyleUploadRejectsDuplicateEnvelopeFields(t *testing.T) {
	h := testUnitHandler(t)
	h.admin.identity = func(context.Context, *http.Request) (string, *bladeauth.Claims, error) {
		return "alice", &bladeauth.Claims{Role: "admin"}, nil
	}
	const raw = `{"manifest":{"name":"other"},"Manifest":{"name":"office","kind":"style","version":"1","title":"办公"}}`
	for _, suffix := range []string{"?dry_run=1", ""} {
		result := call(t, h, http.MethodPost, adminStylesPath+suffix, raw, nil)
		if result.Code != 400 || !strings.Contains(result.Body.String(), "重复字段") {
			t.Fatal(result.Code, result.Body)
		}
	}
}

func TestUnitPatchRejectsDuplicateFields(t *testing.T) {
	h := testUnitHandler(t)
	h.admin.identity = func(context.Context, *http.Request) (string, *bladeauth.Claims, error) {
		return "alice", &bladeauth.Claims{Role: "admin"}, nil
	}
	got := call(t, h, http.MethodPatch, unitPath, `{"locks":{"style":false},"locks":{"style":true}}`, nil)
	if got.Code != http.StatusBadRequest || !strings.Contains(got.Body.String(), "重复字段") {
		t.Fatal(got.Code, got.Body)
	}
}

func TestUnitWriteCommitsAndReturnsSuccessWhenBroadcastFails(t *testing.T) {
	h := testUnitHandler(t)
	h.admin.identity = func(context.Context, *http.Request) (string, *bladeauth.Claims, error) {
		return "alice", &bladeauth.Claims{Role: "admin"}, nil
	}
	if err := h.store.SavePlatform(context.Background(), "unit", []byte(`{"name":"unit","version":"1","kind":"unit","title":"单位","Locks":{"style":true}}`), nil); err != nil {
		t.Fatal(err)
	}
	const origin = "0123456789abcdef0123456789abcdef"
	h.broadcast = func(_ context.Context, name string, payload any) error {
		if name != "profile:changed" || !reflect.DeepEqual(payload, map[string]string{"scope": "unit", "unit_change_origin": origin}) {
			t.Fatal(name, payload)
		}
		return errors.New("relay unavailable")
	}
	req := httptest.NewRequest(http.MethodPatch, unitPath, strings.NewReader(`{"locks":{"style":false}}`))
	req.Header.Set("X-Blade-Unit-Change-Origin", origin)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatal(rec.Code, rec.Body)
	}
	current, err := h.store.UnitOverview(context.Background(), "alice")
	if err != nil || current.Version == "1" || current.Settings.Locks.Style {
		t.Fatal(current, err)
	}
}
