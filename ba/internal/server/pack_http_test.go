package server

import (
	"archive/zip"
	"bytes"
	"context"
	"fmt"
	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
	"github.com/blade-hq/blade-agent/ba/internal/pack"
	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestSafeHTTPDialResolvesChecksAndPins(t *testing.T) {
	for _, ip := range []string{"127.0.0.2", "::1", "::ffff:127.0.0.1", "0.0.0.0", "::", "169.254.169.254", "fe80::1", "100.100.100.200", "fd00:ec2::254", "::ffff:100.100.100.200", "::100.100.100.200", "::127.0.0.1"} {
		if !blockedHTTPIP(net.ParseIP(ip)) {
			t.Fatal(ip)
		}
	}
	for _, ip := range []string{"192.168.130.226", "10.0.0.1", "8.8.8.8"} {
		if blockedHTTPIP(net.ParseIP(ip)) {
			t.Fatal(ip)
		}
	}
	count := 0
	dialed := ""
	lookup := func(context.Context, string) ([]net.IPAddr, error) {
		count++
		if count == 1 {
			return []net.IPAddr{{IP: net.ParseIP("192.168.130.226")}}, nil
		}
		return []net.IPAddr{{IP: net.ParseIP("127.0.0.1")}}, nil
	}
	dial := safeHTTPDial(lookup, func(_ context.Context, _, address string) (net.Conn, error) {
		dialed = address
		return nil, fmt.Errorf("fake")
	})
	dial(context.Background(), "tcp", "search.intra:8099")
	if count != 1 || dialed != "192.168.130.226:8099" {
		t.Fatal(count, dialed)
	}
	dialed = ""
	dial(context.Background(), "tcp", "search.intra:8099")
	if dialed != "" {
		t.Fatal("rebind dialed")
	}
	dial(context.Background(), "tcp", "localhost:80")
	if count != 2 {
		t.Fatal("localhost resolved")
	}
	h := &packHTTPHandler{}
	for i := 0; i < 60; i++ {
		if !h.admit("alice", "app") {
			t.Fatal(i)
		}
	}
	if h.admit("alice", "app") || !h.admit("bob", "app") || !h.admit("alice", "other") {
		t.Fatal("quota isolation")
	}
}

type miniappRoundTrip func(*http.Request) (*http.Response, error)

func (f miniappRoundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestMiniappHTTPMemberPermissionsSecretsAndLimits(t *testing.T) {
	unit := testUnitHandler(t)
	ctx := context.Background()
	db := unit.store.DB
	if _, err := db.Exec(`CREATE TABLE IF NOT EXISTS plugin_configuration(org_id TEXT,owner_id TEXT,plugin_id TEXT,scope TEXT,ciphertext TEXT,revision BIGINT,status TEXT,PRIMARY KEY(org_id,owner_id,plugin_id,scope))`); err != nil {
		t.Fatal(err)
	}
	keys, err := pluginconfig.LoadKeys(t.TempDir(), t.TempDir(), false)
	if err != nil {
		t.Fatal(err)
	}
	secrets := &pluginconfig.Store{DB: db, Keys: keys}
	manifest := []byte(`{"kind":"miniapp","name":"search","version":"1","title":"搜索","permissions":["http"],"http":[{"url":"http://search.intra/api/*","methods":["GET","POST"],"headers":{"Authorization":"Bearer {{secret:token}}"}}],"components":[{"id":"search.page","kind":"iframe","regions":["nav"],"entry":"index.html"}]}`)
	if err = unit.store.SavePlatform(ctx, "miniapp", manifest, map[string]string{"index.html": "hello"}); err != nil {
		t.Fatal(err)
	}
	h := &packHTTPHandler{store: unit.store, auth: unit.auth, secrets: secrets}
	mux := http.NewServeMux()
	mux.Handle("POST "+packHTTPPath, h)
	send := func(body string) *httptest.ResponseRecorder {
		return call(t, mux, "POST", "/api/packs/search/http", body, nil)
	}
	request := `{"method":"GET","url":"http://search.intra/api/search"}`
	if rr := send(request); rr.Code != 403 {
		t.Fatal(rr.Code, rr.Body)
	}
	if err = unit.store.SavePlatform(ctx, "unit", []byte(`{"kind":"unit","name":"unit","title":"单位","miniapps":[{"name":"search","open":true}]}`), nil); err != nil {
		t.Fatal(err)
	}
	if rr := send(request); rr.Code != 400 || !strings.Contains(rr.Body.String(), "管理员还没填写 token") {
		t.Fatal(rr.Code, rr.Body)
	}
	if err = secrets.SetMiniappSecret(ctx, "search", "token", "super-private", []string{"http://search.intra:80"}); err != nil {
		t.Fatal(err)
	}
	calls := 0
	h.transport = miniappRoundTrip(func(r *http.Request) (*http.Response, error) {
		calls++
		if r.Header.Get("Authorization") != "Bearer super-private" || r.Header.Get("Cookie") != "" {
			t.Fatal(r.Header)
		}
		return &http.Response{StatusCode: 401, Header: http.Header{"Content-Type": []string{"application/json"}, "Set-Cookie": []string{"secret-cookie"}}, Body: io.NopCloser(strings.NewReader(`{"detail":"wrong token super-private","escaped":"super-\u0070rivate"}`))}, nil
	})
	rr := send(request)
	if rr.Code != 502 || !strings.Contains(rr.Body.String(), "上游返回内容包含密钥，已拦截") || strings.Contains(rr.Body.String(), "super-private") {
		t.Fatal(rr.Code, rr.Body)
	}
	if _, err = unit.store.DB.Exec(`UPDATE pack_version SET files='invalid-json' WHERE name='search'`); err != nil {
		t.Fatal(err)
	}
	if rr := send(request); rr.Code != 502 {
		t.Fatal("HTTP loaded files", rr.Code, rr.Body)
	}
	if _, err = unit.store.DB.Exec(`UPDATE pack_version SET files='{"index.html":"hello"}' WHERE name='search'`); err != nil {
		t.Fatal(err)
	}
	calls--
	if rr := send(`{"method":"GET","url":"http://search.intra/api/search?bad=%ZZ"}`); rr.Code != 400 {
		t.Fatal(rr.Code, rr.Body)
	}
	for _, request := range []string{`{"method":"GET","url":"http://evil.intra/api/search"}`, `{"method":"DELETE","url":"http://search.intra/api/search"}`, `{"method":"GET","url":"http://search.intra/api/search","headers":{"authorization":"override"}}`, `{"method":"GET","url":"http://search.intra/api/search","headers":{"Cookie":"x"}}`} {
		if rr := send(request); rr.Code != 403 {
			t.Fatal(rr.Code, rr.Body)
		}
	}
	if calls != 1 {
		t.Fatal(calls)
	}
	for _, body := range []string{`{"escaped":"super-\u0070rivate"}`, `{"super-\u0070rivate":"object key"}`, `["super-\u0070rivate"]`} {
		h.transport = miniappRoundTrip(func(r *http.Request) (*http.Response, error) {
			return &http.Response{StatusCode: 200, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(body))}, nil
		})
		if rr := send(request); rr.Code != 502 || !strings.Contains(rr.Body.String(), "上游返回内容包含密钥") {
			t.Fatal("escaped secret", rr.Code, rr.Body)
		}
	}
	if err = secrets.SetMiniappSecret(ctx, "search", "token", "a&b\"c", []string{"http://search.intra:80"}); err != nil {
		t.Fatal(err)
	}
	h.transport = miniappRoundTrip(func(r *http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 200, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(`{"escaped":"a\u0026b\"c"}`))}, nil
	})
	if rr := send(request); rr.Code != 502 {
		t.Fatal(rr.Code, rr.Body)
	}

	if err = secrets.SetMiniappSecret(ctx, "search", "token", "123456", []string{"http://search.intra:80"}); err != nil {
		t.Fatal(err)
	}
	h.transport = miniappRoundTrip(func(r *http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 200, Header: http.Header{}, Body: io.NopCloser(strings.NewReader("123456"))}, nil
	})
	if rr := send(request); rr.Code != 502 || !strings.Contains(rr.Body.String(), "上游返回内容包含密钥") {
		t.Fatal(rr.Code, rr.Body)
	}
	if err = secrets.SetMiniappSecret(ctx, "search", "token", "super-private", []string{"http://search.intra:80"}); err != nil {
		t.Fatal(err)
	}

	if _, err = unit.store.SetMiniappHidden(ctx, "alice", "search", true); err != nil {
		t.Fatal(err)
	}
	if rr := send(request); rr.Code != 403 {
		t.Fatal(rr.Code, rr.Body)
	}
	if _, err = unit.store.SetMiniappHidden(ctx, "alice", "search", false); err != nil {
		t.Fatal(err)
	}
	if _, err = unit.store.SetUnitPaused(ctx, true); err != nil {
		t.Fatal(err)
	}
	if rr := send(request); rr.Code != 403 {
		t.Fatal(rr.Code, rr.Body)
	}
	if _, err = unit.store.SetUnitPaused(ctx, false); err != nil {
		t.Fatal(err)
	}
	h.transport = miniappRoundTrip(func(r *http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 200, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(strings.Repeat("a", maxHTTPResponse+1)))}, nil
	})
	if rr := send(request); rr.Code != 502 {
		t.Fatal(rr.Code, rr.Body)
	}
	if rr := send(`{"method":"POST","url":"http://search.intra/api/search","body":"` + strings.Repeat("a", maxHTTPBody) + `"}`); rr.Code != 400 {
		t.Fatal(rr.Code)
	}
	noHTTP := strings.Replace(string(manifest), `"permissions":["http"],"http":[{"url":"http://search.intra/api/*","methods":["GET","POST"],"headers":{"Authorization":"Bearer {{secret:token}}"}}],`, "", 1)
	if err = unit.store.SavePlatform(ctx, "miniapp", []byte(noHTTP), map[string]string{"index.html": "hello"}); err != nil {
		t.Fatal(err)
	}
	if rr := send(request); rr.Code != 403 {
		t.Fatal(rr.Code, rr.Body)
	}
}

func TestMiniappZipInstallPreviewAndWriteOnlyAdminSecrets(t *testing.T) {
	h := testUnitHandler(t)
	h.admin.identity = func(context.Context, *http.Request) (string, *bladeauth.Claims, error) {
		return "alice", &bladeauth.Claims{Role: "admin"}, nil
	}
	if _, err := h.store.DB.Exec(`CREATE TABLE IF NOT EXISTS plugin_configuration(org_id TEXT,owner_id TEXT,plugin_id TEXT,scope TEXT,ciphertext TEXT,revision BIGINT,status TEXT,PRIMARY KEY(org_id,owner_id,plugin_id,scope))`); err != nil {
		t.Fatal(err)
	}
	keys, err := pluginconfig.LoadKeys(t.TempDir(), t.TempDir(), false)
	if err != nil {
		t.Fatal(err)
	}
	h.secrets = &pluginconfig.Store{DB: h.store.DB, Keys: keys}
	var b bytes.Buffer
	z := zip.NewWriter(&b)
	for name, content := range map[string]string{"Mac-search/pack.json": `{"kind":"miniapp","name":"search","version":"1","title":"搜索","permissions":["http"],"http":[{"url":"http://search.intra/api/*","methods":["GET"],"headers":{"Authorization":"Bearer {{secret:token}}"}}],"components":[{"id":"search.page","kind":"iframe","regions":["nav"],"entry":"index.html"}]}`, "Mac-search/index.html": "hello", "__MACOSX/._Mac-search": "junk"} {
		f, e := z.Create(name)
		if e != nil {
			t.Fatal(e)
		}
		f.Write([]byte(content))
	}
	z.Close()
	table := cloneRoutes(routes)
	bindUnitRoutes(table, h)
	router := routerWithSessionAdmission(table, nil, false)
	for _, suffix := range []string{"?dry_run=1", ""} {
		rr := call(t, router, "POST", adminMiniappsPath+suffix, b.String(), nil)
		if rr.Code != 200 {
			t.Fatal(rr.Code, rr.Body)
		}
		if suffix != "" && (!strings.Contains(rr.Body.String(), "search.intra") || !strings.Contains(rr.Body.String(), `"secrets":["token"]`)) {
			t.Fatal(rr.Body)
		}
	}
	path := adminMiniappsPath + "/search/secrets"
	if rr := call(t, router, "PUT", path, `{"name":"token","value":"real-private-token","origins":["http://search.intra:80"]}`, nil); rr.Code != 200 || !strings.Contains(rr.Body.String(), `"token":"filled"`) {
		t.Fatal(rr.Code, rr.Body)
	}
	for _, endpoint := range []string{path, unitPath, unitPath + "/export"} {
		rr := call(t, router, "GET", endpoint, "", nil)
		if rr.Code != 200 || strings.Contains(rr.Body.String(), "real-private-token") {
			t.Fatal(endpoint, rr.Code, rr.Body)
		}
	}
	if rr := call(t, router, "PUT", path, `{"name":"other","value":"secret"}`, nil); rr.Code != 400 {
		t.Fatal(rr.Code, rr.Body)
	}
	if rr := call(t, router, "PUT", path, `{"name":"token","value":"","origins":["http://search.intra:80"]}`, nil); rr.Code != 200 || !strings.Contains(rr.Body.String(), `"token":"unfilled"`) {
		t.Fatal(rr.Code, rr.Body)
	}
	h.admin.identity = func(context.Context, *http.Request) (string, *bladeauth.Claims, error) {
		return "alice", &bladeauth.Claims{Role: "member"}, nil
	}
	if rr := call(t, router, "GET", path, "", nil); rr.Code != 403 {
		t.Fatal(rr.Code, rr.Body)
	}
}

func TestUnitPackageNamedSecretsCanBeRemoved(t *testing.T) {
	for _, kind := range []string{"miniapp", "style"} {
		t.Run(kind, func(t *testing.T) {
			h := testUnitHandler(t)
			h.admin.identity = func(context.Context, *http.Request) (string, *bladeauth.Claims, error) {
				return "alice", &bladeauth.Claims{Role: "admin"}, nil
			}
			raw := []byte(`{"kind":"` + kind + `","name":"secrets","version":"1","title":"测试"}`)
			files := map[string]string{}
			if kind == "miniapp" {
				raw = []byte(`{"kind":"miniapp","name":"secrets","version":"1","title":"测试","components":[{"id":"secrets.page","kind":"iframe","regions":["nav"],"entry":"index.html"}]}`)
				files["index.html"] = "hello"
			}
			if err := h.store.SavePlatform(context.Background(), kind, raw, files); err != nil {
				t.Fatal(err)
			}
			table := cloneRoutes(routes)
			bindUnitRoutes(table, h)
			router := routerWithSessionAdmission(table, nil, false)
			rr := call(t, router, "DELETE", "/api/admin/"+kind+"s/secrets", "", nil)
			if rr.Code != 200 {
				t.Fatal(rr.Code, rr.Body)
			}
			var count int
			if err := h.store.DB.QueryRow(`SELECT count(*) FROM pack_install WHERE name='secrets'`).Scan(&count); err != nil || count != 0 {
				t.Fatal(count, err)
			}
		})
	}
}

func TestMiniappHTTPLimitsBeforeStore(t *testing.T) {
	h := &packHTTPHandler{auth: extraAuthClient(t, "alice")}
	for i := 0; i < 60; i++ {
		h.admit("alice", "missing")
	}
	r := httptest.NewRequest("POST", "/api/packs/missing/http", strings.NewReader(`{}`))
	r.SetPathValue("name", "missing")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 429 {
		t.Fatal(w.Code, w.Body)
	}
}

func TestMiniappSecretOriginsUpdateImportAndRemoval(t *testing.T) {
	h := testUnitHandler(t)
	ctx := context.Background()
	h.admin.identity = func(context.Context, *http.Request) (string, *bladeauth.Claims, error) {
		return "alice", &bladeauth.Claims{Role: "admin"}, nil
	}
	keys, err := pluginconfig.LoadKeys(t.TempDir(), t.TempDir(), false)
	if err != nil {
		t.Fatal(err)
	}
	h.secrets = &pluginconfig.Store{DB: h.store.DB, Keys: keys}
	raw := `{"kind":"miniapp","name":"search","version":"1","title":"搜索","permissions":["http"],"http":[{"url":"https://old.intra/api/*","methods":["GET"],"headers":{"Authorization":"Bearer {{secret:token}}"}}],"components":[{"id":"search.page","kind":"iframe","regions":["nav"],"entry":"index.html"}]}`
	files := map[string]string{"index.html": "page"}
	install := func(raw string) {
		t.Helper()
		if err := h.store.SavePlatform(ctx, "miniapp", []byte(raw), files); err != nil {
			t.Fatal(err)
		}
	}
	open := func() {
		t.Helper()
		if err := h.store.SavePlatform(ctx, "unit", []byte(`{"kind":"unit","name":"unit","title":"单位","miniapps":[{"name":"search","open":true}]}`), nil); err != nil {
			t.Fatal(err)
		}
	}
	install(raw)
	open()
	table := cloneRoutes(routes)
	bindUnitRoutes(table, h)
	admin := routerWithSessionAdmission(table, nil, false)
	if rr := call(t, admin, "PUT", adminMiniappsPath+"/search/secrets", `{"name":"token","value":"bound-token","origins":["https://old.intra:443"]}`, nil); rr.Code != 200 {
		t.Fatal(rr.Code, rr.Body)
	}
	proxy := &packHTTPHandler{store: h.store, secrets: h.secrets, auth: h.auth, transport: miniappRoundTrip(func(r *http.Request) (*http.Response, error) {
		if r.Header.Get("Authorization") != "Bearer bound-token" {
			t.Fatal("missing credential")
		}
		return &http.Response{StatusCode: 200, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(`{"ok":true}`))}, nil
	})}
	mux := http.NewServeMux()
	mux.Handle("POST "+packHTTPPath, proxy)
	request := func(host string) *httptest.ResponseRecorder {
		return call(t, mux, "POST", "/api/packs/search/http", `{"method":"GET","url":"https://`+host+`/api/search"}`, nil)
	}
	if rr := request("old.intra"); rr.Code != 200 {
		t.Fatal(rr.Code, rr.Body)
	}
	changed := strings.ReplaceAll(raw, "old.intra", "new.intra")
	preview, err := h.store.PreviewMiniapp(ctx, pack.PackageInput{Manifest: []byte(changed), Files: files})
	if err != nil || len(preview.PreviousHTTP) != 1 {
		t.Fatal(preview, err)
	}
	// Simulate another administrator changing the destination after this page
	// displayed the old origin. Saving must not silently approve the new one.
	install(changed)
	if rr := call(t, admin, "GET", adminMiniappsPath+"/search/secrets", "", nil); rr.Code != 200 || !strings.Contains(rr.Body.String(), `"token":"changed"`) {
		t.Fatal(rr.Code, rr.Body)
	}
	for _, body := range []string{`{"name":"token","value":"replacement"}`, `{"name":"token","value":"replacement","origins":["https://old.intra:443"]}`} {
		if rr := call(t, admin, "PUT", adminMiniappsPath+"/search/secrets", body, nil); rr.Code != 409 || !strings.Contains(rr.Body.String(), "小程序地址已变化，请刷新后确认再填写") {
			t.Fatal(rr.Code, rr.Body)
		}
	}
	credential, e := h.secrets.MiniappSecret(ctx, "search", "token")
	if e != nil || credential.Value != "bound-token" || credential.Status([]string{"https://new.intra:443"}) != "changed" {
		t.Fatal("stale approval changed credential", e)
	}
	if rr := request("new.intra"); rr.Code != 400 || !strings.Contains(rr.Body.String(), "访问地址变了") {
		t.Fatal(rr.Code, rr.Body)
	}
	// Unit import must show rule changes even when permission names are unchanged.
	delivery, err := h.store.ExportUnit(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for i := range delivery.Miniapps {
		delivery.Miniapps[i].Manifest = bytes.ReplaceAll(delivery.Miniapps[i].Manifest, []byte("new.intra"), []byte("third.intra"))
	}
	summary, err := h.store.ImportUnit(ctx, delivery, true)
	if err != nil || len(summary.MiniappPermissions) != 1 || summary.MiniappPermissions[0].HTTP[0].URL != "https://third.intra/api/*" || len(summary.MiniappPermissions[0].PreviousHTTP) != 1 {
		t.Fatal(summary, err)
	}
	if _, err = h.store.ImportUnit(ctx, delivery, false); err != nil {
		t.Fatal(err)
	}
	if rr := request("third.intra"); rr.Code != 400 || !strings.Contains(rr.Body.String(), "访问地址变了") {
		t.Fatal(rr.Code, rr.Body)
	}
	// Querying a single secret state cannot parse unrelated packages/files.
	if _, err = h.store.DB.Exec(`UPDATE pack_version SET files='invalid-json' WHERE name='search'`); err != nil {
		t.Fatal(err)
	}
	if rr := call(t, admin, "GET", adminMiniappsPath+"/search/secrets", "", nil); rr.Code != 200 {
		t.Fatal(rr.Code, rr.Body)
	}
	if _, err = h.store.DB.Exec(`UPDATE pack_version SET files='{"index.html":"page"}' WHERE name='search'`); err != nil {
		t.Fatal(err)
	}
	if err = h.store.RemoveMiniapp(ctx, "search"); err != nil {
		t.Fatal(err)
	}
	install(raw)
	open()
	if rr := call(t, admin, "GET", adminMiniappsPath+"/search/secrets", "", nil); rr.Code != 200 || !strings.Contains(rr.Body.String(), `"token":"unfilled"`) {
		t.Fatal(rr.Code, rr.Body)
	}
	if rr := request("old.intra"); rr.Code != 400 || !strings.Contains(rr.Body.String(), "管理员还没填写 token") {
		t.Fatal(rr.Code, rr.Body)
	}
}

func TestMiniappHTTPQuotaDoesNotRecordUnavailableNames(t *testing.T) {
	unit := testUnitHandler(t)
	h := &packHTTPHandler{store: unit.store, auth: unit.auth}
	mux := http.NewServeMux()
	mux.Handle("POST "+packHTTPPath, h)
	for i := 0; i < 100; i++ {
		rr := call(t, mux, "POST", fmt.Sprintf("/api/packs/missing-%d/http", i), `{}`, nil)
		if rr.Code != 403 {
			t.Fatal(rr.Code, rr.Body)
		}
	}
	raw := []byte(`{"kind":"miniapp","name":"closed","version":"1","title":"未开放","permissions":["http"],"http":[{"url":"https://service.intra/*","methods":["GET"]}],"components":[{"id":"closed.page","kind":"iframe","regions":["nav"],"entry":"index.html"}]}`)
	if err := unit.store.SavePlatform(context.Background(), "miniapp", raw, map[string]string{"index.html": "hello"}); err != nil {
		t.Fatal(err)
	}
	if rr := call(t, mux, "POST", "/api/packs/closed/http", `{}`, nil); rr.Code != 403 {
		t.Fatal(rr.Code, rr.Body)
	}
	if len(h.limits) != 0 {
		t.Fatal("unavailable names allocated quota", len(h.limits))
	}
	// A stale row is not swept on every request, only at the cleanup interval.
	h.limits = map[[2]string]httpLimit{{"old", "app"}: {start: time.Now().Add(-2 * time.Minute), count: 5}}
	h.lastCleanup = time.Now()
	h.quota("alice", "missing", false)
	if len(h.limits) != 1 {
		t.Fatal("swept on every request")
	}
	h.lastCleanup = time.Now().Add(-2 * time.Minute)
	h.quota("alice", "missing", false)
	if len(h.limits) != 0 {
		t.Fatal("expired quota was not removed")
	}
}
