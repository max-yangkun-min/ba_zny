package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/lazytools"
	"github.com/blade-hq/blade-agent/ba/internal/pack"
	"github.com/blade-hq/blade-agent/ba/internal/packrecords"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/runner/tools"
	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
)

func TestPackRecordLazyToolUsesAuthenticatedStoreAndNotifies(t *testing.T) {
	d, _ := dispatchFixture(t)
	events := eventFixture(t, d)
	db := d.business.store.DB
	if _, err := db.Exec(`CREATE TABLE pack_record(user_id TEXT,pack TEXT,collection TEXT,id TEXT,data TEXT,rev INTEGER,updated_at TEXT,PRIMARY KEY(user_id,pack,collection,id))`); err != nil {
		t.Fatal(err)
	}
	ps, err := pack.New(db, false, "../../..")
	if err != nil {
		t.Fatal(err)
	}
	_, err = ps.SaveFixture(context.Background(), "u", []byte(`{"name":"cases","version":"2","title":"案件台","collections":[{"name":"cases","fields":{"title":"string","day":"date"}}]}`), nil)
	if err != nil {
		t.Fatal(err)
	}
	records := packrecords.Store{Store: events.store.Store}
	resolved := call(t, events, http.MethodGet, "/api/packs/cases/sessions/by-tag?tag=case%3A1234", "", map[string]string{"name": "cases"})
	if resolved.Code != http.StatusOK || !strings.Contains(resolved.Body.String(), `"session_id":"s1"`) {
		t.Fatal("tag route unavailable", resolved.Code, resolved.Body)
	}
	notifications := 0
	h := &packRecordHandler{store: records, auth: extraAuthClient(t, "u"), notify: func(_ context.Context, event, room string, value any) error {
		if event != "pack:records_changed" || room != "user:u" {
			t.Fatal(event, room)
		}
		notifications++
		return nil
	}}
	mux := http.NewServeMux()
	mux.Handle("GET "+packRecordsPath, h)
	mux.Handle("POST "+packRecordsPath, h)
	mux.Handle("DELETE "+packRecordPath, h)
	identity := func(_ context.Context, r *http.Request) (string, *bladeauth.Claims, error) {
		if r.Header.Get("Authorization") != "Bearer run-token" {
			return "", nil, fmt.Errorf("wrong credential")
		}
		return "u", nil, nil
	}
	owner := func(_ *http.Request, sid, user string) bool {
		var actual string
		return db.QueryRow(`SELECT user_id FROM sessions WHERE id=?`, sid).Scan(&actual) == nil && actual == user
	}
	gateway := httptest.NewServer(runnerServiceAuth(make([]byte, 32), platformAPIHandler(mux, identity, owner)))
	defer gateway.Close()
	api, _ := serverapi.New(gateway.URL, make([]byte, 32))
	api.EnablePluginGateway(gateway.URL)
	tool, err := tools.New(context.Background(), serverapi.RunSpec{SessionID: "s1", UserID: "u", Mode: "executing", SandboxServiceSpec: &serverapi.SandboxServiceSpec{UserID: "u"}}, serverapi.Credential{}, map[string]string{"BLADE_API_TOKEN": "run-token"}, api, make([]byte, 32), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer tool.Close()
	sources, err := records.Sources(context.Background(), "u", true)
	if err != nil || len(sources) != 1 {
		t.Fatal(sources, err)
	}
	if len(lazytools.Search(sources, "pack_records_upsert", 8)) == 0 {
		t.Fatal("record tool not discoverable")
	}
	upsert := tool.Call(context.Background(), "root", "lazy:run", "one", map[string]any{"tool": "pack:cases/cases/pack_records_upsert", "arguments": map[string]any{"id": "1234", "data": map[string]any{"title": "法院传票", "day": "2026-11-07"}}})
	if upsert.IsError || !strings.Contains(upsert.Output, "法院传票") {
		t.Fatalf("write failed: %+v", upsert)
	}
	query := tool.Call(context.Background(), "root", "lazy:run", "two", map[string]any{"tool": "pack:cases/cases/pack_records_query", "arguments": map[string]any{}})
	if query.IsError || !strings.Contains(query.Output, "法院传票") {
		t.Fatalf("read failed: %+v", query)
	}
	bad := tool.Call(context.Background(), "root", "lazy:run", "bad", map[string]any{"tool": "pack:cases/cases/pack_records_upsert", "arguments": map[string]any{"id": "1234", "data": map[string]any{"undeclared": 1}}})
	if !bad.IsError {
		t.Fatal("undeclared field accepted")
	}
	bad = tool.Call(context.Background(), "root", "lazy:run", "cross-pack", map[string]any{"tool": "pack:cases/cases/pack_records_upsert", "arguments": map[string]any{"pack": "foreign", "id": "1234", "data": map[string]any{"title": "foreign"}}})
	if !bad.IsError {
		t.Fatal("page-selected pack override accepted")
	}
	if notifications != 1 {
		t.Fatal("wrong notification count", notifications)
	}
	var n int
	if err = db.QueryRow(`SELECT COUNT(*) FROM pack_event WHERE type='record:cases'`).Scan(&n); err != nil || n != 1 {
		t.Fatal("internal event missing", n, err)
	}
	rows, err := records.Query(context.Background(), "u", "cases", "cases", nil, 100, 0)
	if err != nil || len(rows) != 1 {
		t.Fatal(rows, err)
	}
	var data map[string]any
	_ = json.Unmarshal(rows[0].Data, &data)
	if data["title"] != "法院传票" {
		t.Fatal(data)
	}
	if _, err = ps.EnableFixture(context.Background(), "u", "cases", false); err != nil {
		t.Fatal(err)
	}
	resolved = call(t, events, http.MethodGet, "/api/packs/cases/sessions/by-tag?tag=case%3A1234", "", map[string]string{"name": "cases"})
	if resolved.Code != http.StatusNotFound {
		t.Fatal("disabled tag route exposed", resolved.Code)
	}
	query = tool.Call(context.Background(), "root", "lazy:run", "stale", map[string]any{"tool": "pack:cases/cases/pack_records_query", "arguments": map[string]any{}})
	if !query.IsError {
		t.Fatal("stale tool retained access")
	}
	sources, err = records.Sources(context.Background(), "u", true)
	if err != nil || len(sources) != 0 {
		t.Fatal("disabled tools remained", sources, err)
	}
}

func TestPackRecordMemberRESTUsesPermissionsAndNotifies(t *testing.T) {
	d, _ := dispatchFixture(t)
	events := eventFixture(t, d)
	db := events.store.DB
	if _, err := db.Exec(`CREATE TABLE pack_record(user_id TEXT,pack TEXT,collection TEXT,id TEXT,data TEXT,rev INTEGER,updated_at TEXT,PRIMARY KEY(user_id,pack,collection,id))`); err != nil {
		t.Fatal(err)
	}
	ps, err := pack.New(db, false, "../../..")
	if err != nil {
		t.Fatal(err)
	}
	for name, permission := range map[string]string{"notes": `,"permissions":["records.write"]`, "readonly": ""} {
		raw := fmt.Sprintf(`{"kind":"miniapp","name":%q,"title":"记录","version":"1"%s,"components":[{"id":%q,"kind":"iframe","title":"记录","regions":["nav"],"entry":"view.html"}],"collections":[{"name":"notes","title":"记录","fields":{"title":"string"}}]}`, name, permission, name+".board")
		if err := ps.SavePlatform(t.Context(), "miniapp", []byte(raw), map[string]string{"view.html": "<p>Notes</p>"}); err != nil {
			t.Fatal(err)
		}
	}
	if err := ps.PatchUnit(t.Context(), "0", map[string]json.RawMessage{"miniapps": json.RawMessage(`[{"name":"notes","open":true},{"name":"readonly","open":true}]`)}); err != nil {
		t.Fatal(err)
	}
	events.store.Packs = ps
	notifications := 0
	h := &packRecordHandler{store: packrecords.Store{Store: events.store.Store}, auth: extraAuthClient(t, "u"), notify: func(_ context.Context, event, room string, value any) error {
		if event != "pack:records_changed" || room != "user:u" || value.(map[string]string)["collection"] != "notes" {
			t.Fatalf("%s %s %#v", event, room, value)
		}
		notifications++
		return nil
	}}
	mux := http.NewServeMux()
	mux.Handle("POST "+packRecordsPath, h)
	mux.Handle("PUT "+packRecordPath, h)
	mux.Handle("DELETE "+packRecordPath, h)
	request := func(method, path, body string, want int) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(method, "/api/packs/"+path, strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer token")
		response := httptest.NewRecorder()
		mux.ServeHTTP(response, r)
		if response.Code != want {
			t.Fatalf("%s %s: %d %s", method, path, response.Code, response.Body)
		}
		return response
	}
	request("POST", "readonly/records/notes", `{"data":{"title":"denied"}}`, 403)
	request("POST", "notes/records/other", `{"data":{"title":"denied"}}`, 404)
	request("PUT", "notes/records/notes/one", `{"data":{"title":42}}`, 400)
	created := request("POST", "notes/records/notes", `{"data":{"title":"created"}}`, 200)
	var record packrecords.Record
	if err := json.Unmarshal(created.Body.Bytes(), &record); err != nil || record.ID == "" {
		t.Fatal(created.Body, err)
	}
	path := "notes/records/notes/" + record.ID
	request("PUT", path, `{"data":{"title":"updated"}}`, 200)
	request("PUT", path, `{"data":{"title":"updated"}}`, 200)
	request("DELETE", path, "", 200)
	if notifications != 3 {
		t.Fatal("expected one invalidation per change", notifications)
	}
}
