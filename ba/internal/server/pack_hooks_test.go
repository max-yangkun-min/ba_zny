package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/pack"
)

func TestPublicPackHookDoesNotUseLoginIdentity(t *testing.T) {
	d, _ := dispatchFixture(t)
	s := eventFixture(t, d)
	ctx := context.Background()
	ps, err := pack.New(s.store.DB, false, "../../..")
	if err != nil {
		t.Fatal(err)
	}
	s.store.Packs = ps
	if _, err = s.store.DB.Exec(`CREATE TABLE pack_hook_key(user_id TEXT,pack TEXT,key_hash TEXT UNIQUE,minute BIGINT,requests INTEGER,PRIMARY KEY(user_id,pack))`); err != nil {
		t.Fatal(err)
	}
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
	key, err := s.store.RotateHookKey(ctx, "u", "case-desk")
	if err != nil {
		t.Fatal(err)
	}
	table := []route{{path: packHookPath, methods: []string{"POST"}, handler: http.HandlerFunc(s.serveHook)}}
	router := routerWithRoutesPolicy(table, nil, true)
	post := func(key, body string, want int) {
		t.Helper()
		r := httptest.NewRequest("POST", "/api/hooks/packs/case-desk/events", strings.NewReader(body))
		r.Header.Set("X-Blade-Key", key)
		r.Header.Set("Authorization", "Bearer unrelated")
		w := httptest.NewRecorder()
		router.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatal(w.Code, w.Body.String())
		}
	}
	for _, key := range []string{"", "wrong", strings.Repeat("x", 43)} {
		post(key, `not JSON`, 401)
	}
	body := `{"type":"mail","payload":{"subject":"法院传票 案号 1"},"dedupe_key":"one","user_id":"victim"}`
	post(key, body, 202)
	post(key, body, 202)
	var user string
	var count int
	if err = s.store.DB.QueryRow(`SELECT user_id FROM pack_event WHERE pack='case-desk'`).Scan(&user); err != nil || user != "u" {
		t.Fatal(user, err)
	}
	if err = s.store.DB.QueryRow(`SELECT COUNT(*) FROM pack_event WHERE pack='case-desk'`).Scan(&count); err != nil || count != 1 {
		t.Fatal(count, err)
	}
	w := call(t, http.HandlerFunc(s.hookKeyHandler), "GET", "/api/packs/case-desk/hook-key", "", map[string]string{"name": "case-desk"})
	var status map[string]any
	if err = json.Unmarshal(w.Body.Bytes(), &status); err != nil {
		t.Fatal(err)
	}
	if w.Code != 200 || status["key"] != nil || status["configured"] != true {
		t.Fatal(w.Body.String())
	}
	if _, err = s.store.RotateHookKey(ctx, "u", "case-desk"); err != nil {
		t.Fatal(err)
	}
	post(key, body, 401)
	key, err = s.store.RotateHookKey(ctx, "u", "case-desk")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = ps.SetMiniappHidden(ctx, "u", "case-desk", true); err != nil {
		t.Fatal(err)
	}
	post(key, body, 401)
	if _, err = ps.SetMiniappHidden(ctx, "u", "case-desk", false); err != nil {
		t.Fatal(err)
	}
	post(key, body+`{}`, 400)
	post(key, strings.Repeat(" ", maxPackEventBody)+body, 400)
	if _, err = s.store.DB.Exec(`UPDATE pack_hook_key SET minute=?,requests=60`, time.Now().Unix()/60); err != nil {
		t.Fatal(err)
	}
	post(key, body, 429)
}

func TestPackHookURLUsesExternalAddress(t *testing.T) {
	for _, test := range []struct{ configured, host, proto, want string }{
		{"https://ba.example/platform/", "127.0.0.1:8020", "http", "https://ba.example/platform/api/hooks/packs/case-desk/events"},
		{"", "ba.example", "https", "https://ba.example/api/hooks/packs/case-desk/events"},
		{"", "127.0.0.1:8020", "http", ""}, {"http://localhost:8020", "ba.example", "https", ""},
		{"http://[::1]:8020", "ba.example", "https", ""},
	} {
		t.Run(test.configured+test.host, func(t *testing.T) {
			t.Setenv("BLADE_PUBLIC_API_URL", test.configured)
			r := httptest.NewRequest("GET", "http://"+test.host+"/", nil)
			r.Header.Set("X-Forwarded-Proto", test.proto)
			if got := packHookURL(r, "case-desk"); got != test.want {
				t.Fatal(got, test.want)
			}
		})
	}
}
