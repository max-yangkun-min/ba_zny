package server

import (
	"context"
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/actiongate"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
)

func TestApprovalDecisionRejectsSandboxAndUsesFrozenDigest(t *testing.T) {
	chain, users := newTestChain(t, &fakeVerifier{claims: claimsFor("alice")}, nil)
	chain.purposeKey = []byte(strings.Repeat("k", 32))
	if _, e := users.DB.Exec(actiongate.Schema + `CREATE TABLE queued_chat_messages(id TEXT,session_id TEXT,client_request_id TEXT,execution_id TEXT,target_run_id TEXT);CREATE TABLE prepared_chat_requests(session_id TEXT,client_request_id TEXT,item_id TEXT,payload TEXT);`); e != nil {
		t.Fatal(e)
	}
	raw := "sk-blade-v3-shared"
	backend, e := serviceauth.SealCredential(chain.purposeKey, "backend", raw, time.Now().Add(time.Hour))
	if e != nil {
		t.Fatal(e)
	}
	runtime, e := serviceauth.SealCredential(chain.purposeKey, "runtime", raw, time.Now().Add(time.Hour))
	if e != nil {
		t.Fatal(e)
	}
	owner, e := chain.ResolveUserID(context.Background(), bearer(backend), false)
	if e != nil {
		t.Fatal(e)
	}
	store := &actiongate.Store{DB: users.DB, CipherKey: chain.purposeKey}
	pending, e := store.Check(context.Background(), actiongate.Call{Owner: owner, Session: "s", Request: "r", Execution: "e", ToolCall: "t", Adapter: "connector", Source: "mail", Tool: "message_send", Arguments: map[string]any{"to": []string{"to@example.test"}}}, "ask", true, false, nil, nil)
	if e != nil {
		t.Fatal(e)
	}
	h := &actionApprovalHandler{store: store, identity: chain.consoleIdentity, key: chain.purposeKey}
	for _, tc := range []struct {
		token string
		want  int
	}{{raw, 403}, {runtime, 403}, {backend, 200}, {"interactive-native-jwt", 200}} {
		body := fmt.Sprintf(`{"expected_revision":%d,"payload_digest":%q,"decision_request_id":"user-message","approve":true}`, pending.Revision, pending.Digest)
		r := httptest.NewRequest("POST", approvalsPath+"/"+pending.ID+"/decision", strings.NewReader(body))
		r.SetPathValue("approval_id", pending.ID)
		r.Header.Set("Authorization", "Bearer "+tc.token)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != tc.want {
			t.Fatalf("decision %d want %d: %s", w.Code, tc.want, w.Body.String())
		}
	}
	final, e := store.Get(context.Background(), owner, pending.ID)
	if e != nil || final.State != "approved" {
		t.Fatal(final, e)
	}
}
