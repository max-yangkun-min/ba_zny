package server

import (
	"context"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/actiongate"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
)

func TestOnlyBackendCredentialCanRegisterOwnerOrigin(t *testing.T) {
	chain, users := newTestChain(t, &fakeVerifier{claims: claimsFor("alice")}, nil)
	chain.purposeKey = []byte(strings.Repeat("k", 32))
	if _, err := users.DB.Exec(actiongate.Schema + `CREATE TABLE sessions(id TEXT PRIMARY KEY,user_id TEXT); CREATE TABLE prepared_chat_requests(session_id TEXT,client_request_id TEXT,item_id TEXT,payload TEXT); CREATE TABLE queued_chat_messages(id TEXT,session_id TEXT,client_request_id TEXT,execution_id TEXT,target_run_id TEXT);`); err != nil {
		t.Fatal(err)
	}
	h := &actionOriginHandler{store: &actiongate.Store{DB: users.DB}, identity: chain.consoleIdentity, key: chain.purposeKey}
	raw := "sk-blade-v3-previously-shared"
	runtime, err := serviceauth.SealCredential(chain.purposeKey, "runtime", raw, time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	backend, err := serviceauth.SealCredential(chain.purposeKey, "backend", raw, time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	owner, err := chain.ResolveUserID(context.Background(), bearer(backend), false)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = h.store.DB.Exec("INSERT INTO sessions VALUES('own-session',?)", owner); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		token string
		want  int
	}{{raw, 403}, {runtime, 403}, {backend, 200}} {
		req := httptest.NewRequest("POST", actionBindingsPath, strings.NewReader(`{"session_id":"own-session","request_id":"request","origin_ids":["owner-command"],"origins":[{"id":"owner-command","kind":"owner"}]}`))
		req.Header.Set("Authorization", "Bearer "+tc.token)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != tc.want {
			t.Fatalf("purpose endpoint: got %d want %d: %s", w.Code, tc.want, w.Body.String())
		}
		req = httptest.NewRequest("GET", actionBindingsPath+"?session_id=own-session&execution_id=missing-run", nil)
		req.Header.Set("Authorization", "Bearer "+tc.token)
		w = httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != tc.want {
			t.Fatalf("execution origin credential boundary: %d want %d: %s", w.Code, tc.want, w.Body.String())
		}
		if tc.want == 200 && !strings.Contains(w.Body.String(), `"kind":"external"`) {
			t.Fatal("unknown execution elevated", w.Body.String())
		}
	}
	if _, err = h.store.ExecutionOrigins(context.Background(), owner, "unbound", "unbound"); err != nil {
		t.Fatal(err)
	}
}
