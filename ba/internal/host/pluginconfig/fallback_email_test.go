package pluginconfig

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

type emailTestState struct {
	mu       sync.Mutex
	calls    int
	status   int
	lost     bool
	headers  []http.Header
	accepted map[string]string
}

func (st *emailTestState) set(status int, lost bool) {
	st.mu.Lock()
	defer st.mu.Unlock()
	st.status = status
	st.lost = lost
}

func (st *emailTestState) callCount() int {
	st.mu.Lock()
	defer st.mu.Unlock()
	return st.calls
}

func (st *emailTestState) lastHeader() http.Header {
	st.mu.Lock()
	defer st.mu.Unlock()
	return st.headers[len(st.headers)-1]
}

func emailFixture(t *testing.T) (*EmailService, *emailTestState) {
	t.Helper()
	store, _, _ := fixture(t)
	for _, q := range []string{`CREATE TABLE users(id TEXT PRIMARY KEY,display_name TEXT)`, `INSERT INTO users VALUES('alice','Alice'),('bob','Bob')`, `CREATE TABLE fallback_email_identity(owner_id TEXT PRIMARY KEY,address TEXT UNIQUE NOT NULL)`, `CREATE TABLE fallback_email_delivery(owner_id TEXT,request_id TEXT,digest TEXT,payload TEXT,created_at BIGINT,provider_id TEXT,status TEXT,PRIMARY KEY(owner_id,request_id))`} {
		if _, e := store.DB.Exec(q); e != nil {
			t.Fatal(e)
		}
	}
	st := &emailTestState{status: 200, accepted: map[string]string{}}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "GET" {
			fmt.Fprint(w, `{"last_event":"delivered"}`)
			return
		}
		st.mu.Lock()
		st.calls++
		st.headers = append(st.headers, r.Header.Clone())
		status, lost := st.status, st.lost
		key := r.Header.Get("Idempotency-Key")
		var id string
		if status == 200 {
			id = st.accepted[key]
			if id == "" {
				id = fmt.Sprint("email-", len(st.accepted)+1)
				st.accepted[key] = id
			}
		}
		st.mu.Unlock()
		if status != 200 {
			w.WriteHeader(status)
			return
		}
		if key == "" {
			t.Error("missing provider idempotency key")
		}
		if lost {
			h := w.(http.Hijacker)
			c, _, _ := h.Hijack()
			_ = c.Close()
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"id": id})
	}))
	t.Cleanup(server.Close)
	service := &EmailService{Store: store, HTTP: server.Client(), Endpoint: server.URL}
	return service, st
}
func TestFallbackEmailLostACKFreezesPayloadAcrossRestart(t *testing.T) {
	s, st := emailFixture(t)
	ctx := context.Background()
	key := "private-provider-key"
	if _, e := s.Configure(ctx, true, &key); e != nil {
		t.Fatal(e)
	}
	in := EmailInput{RequestID: "one", To: []string{"a@example.com"}, Subject: "主题", Body: "正文"}
	digest := EmailDigest(in)
	attachments := func() ([]EmailAttachment, error) { return []EmailAttachment{{"report.txt", "eA==", "text/plain"}}, nil }
	st.set(200, true)
	if _, e := s.Send(ctx, "alice", in, digest, attachments); e == nil {
		t.Fatal("lost response succeeded")
	}
	r, _ := s.row(ctx, "alice", "one")
	if r.Status != "uncertain" {
		t.Fatal(r)
	}
	p, _ := s.payload("alice", "one", r)
	if strings.Contains(r.Payload, key) || !strings.Contains(fmt.Sprint(p.Message), EmailFooter) {
		t.Fatal("unencrypted payload or missing footer")
	}
	if _, e := s.Store.DB.Exec(`UPDATE users SET display_name='新姓名' WHERE id='alice'`); e != nil {
		t.Fatal(e)
	}
	identity, e := s.Identity(ctx, "alice")
	if e != nil || identity["name"] != "新姓名的助手" || !strings.Contains(p.Message["from"].(string), "Alice的助手") {
		t.Fatal("sender profile/freeze", identity, e)
	}
	// A later definitive refusal cannot erase a prior uncertain submission.
	st.set(401, false)
	if _, e := s.Send(ctx, "alice", in, digest, attachments); e == nil {
		t.Fatal("401 succeeded")
	}
	r, _ = s.row(ctx, "alice", "one")
	if r.Status != "uncertain" {
		t.Fatal(r.Status)
	}
	st.set(200, false)
	restarted := &EmailService{Store: s.Store, HTTP: s.HTTP, Endpoint: s.Endpoint}
	result, e := restarted.Send(ctx, "alice", in, digest, func() ([]EmailAttachment, error) { t.Fatal("retry reread mutable attachments"); return nil, nil })
	if e != nil || result["status"] != "accepted" {
		t.Fatal(result, e)
	}
	r, _ = s.row(ctx, "alice", "one")
	if st.lastHeader().Get("Idempotency-Key") != p.Key {
		t.Fatal("retry changed frozen provider idempotency key")
	}
	if r.Payload != "" || !r.Provider.Valid {
		t.Fatalf("expected delivered payload scrubbed while keeping provider_id, got %+v", r)
	}
	count := st.callCount()
	if _, e = s.Send(ctx, "alice", in, digest, attachments); e != nil || st.callCount() != count {
		t.Fatal("accepted operation repeated", e)
	}
	if _, e = s.Send(ctx, "alice", in, "different", attachments); e == nil {
		t.Fatal("mutated request accepted")
	}
	delivery, e := s.Delivery(ctx, "alice", "one")
	if e != nil || delivery["status"] != "delivered" {
		t.Fatal(delivery, e)
	}
	if _, e = s.Delivery(ctx, "bob", "one"); e == nil {
		t.Fatal("receipt crossed user boundary")
	}
}
func TestFallbackEmailRejectedAndSafetyDeadline(t *testing.T) {
	s, st := emailFixture(t)
	ctx := context.Background()
	key := "key"
	_, _ = s.Configure(ctx, true, &key)
	now := time.Now()
	s.Now = func() time.Time { return now }
	in := EmailInput{RequestID: "retry", To: []string{"a@example.com"}, Subject: "主题", Body: "正文"}
	digest := EmailDigest(in)
	files := func() ([]EmailAttachment, error) { return nil, nil }
	st.set(401, false)
	_, e := s.Send(ctx, "alice", in, digest, files)
	if e == nil {
		t.Fatal("rejection succeeded")
	}
	r, _ := s.row(ctx, "alice", in.RequestID)
	if r.Status != "rejected" {
		t.Fatal(r)
	}
	old, _ := s.payload("alice", in.RequestID, r)
	key = "fixed-key"
	_, _ = s.Configure(ctx, true, &key)
	st.set(200, false)
	if _, e = s.Send(ctx, "alice", in, digest, files); e != nil {
		t.Fatal(e)
	}
	lastHeader := st.lastHeader()
	if lastHeader.Get("Idempotency-Key") == old.Key || lastHeader.Get("Authorization") != "Bearer "+key {
		t.Fatal("rejected retry did not use repaired configuration")
	}
	r, _ = s.row(ctx, "alice", in.RequestID)
	if r.Payload != "" || !r.Provider.Valid {
		t.Fatalf("expected delivered payload scrubbed, got %+v", r)
	}
	in.RequestID = "uncertain"
	st.set(200, true)
	_, _ = s.Send(ctx, "alice", in, EmailDigest(in), files)
	count := st.callCount()
	now = now.Add(23 * time.Hour)
	if _, e = s.Send(ctx, "alice", in, EmailDigest(in), files); e == nil || st.callCount() != count {
		t.Fatal("unsafe expired retry", e)
	}
	r, _ = s.row(ctx, "alice", in.RequestID)
	if r.Payload != "" {
		t.Fatalf("expected expired uncertain payload scrubbed, got %+v", r)
	}
	_, _ = s.Configure(ctx, false, nil)
	if s.Available(ctx) {
		t.Fatal("disabled email available")
	}
	in.RequestID = "disabled"
	if _, e = s.Send(ctx, "alice", in, EmailDigest(in), files); e == nil || st.callCount() != count {
		t.Fatal("disabled email submitted", e)
	}
}

func TestFallbackEmailNativeReceiptKeepsMessageWithoutProviderSecrets(t *testing.T) {
	s, st := emailFixture(t)
	ctx := context.Background()
	key := "private-provider-key"
	if _, err := s.Configure(ctx, true, &key); err != nil {
		t.Fatal(err)
	}
	in := EmailInput{RequestID: "native", To: []string{"a@example.com"}, Subject: "主题", Body: "正文"}
	message, err := s.Prepare(ctx, "alice", in, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.SendFrozen(ctx, "alice", in, "digest", message); err != nil {
		t.Fatal(err)
	}
	r, err := s.row(ctx, "alice", "native")
	if err != nil {
		t.Fatal(err)
	}
	p, err := s.payload("alice", "native", r)
	if err != nil || p.APIKey != "" || p.Key != "" || p.Message["from"] != message["from"] {
		t.Fatal("native receipt must retain its message without provider secrets", err)
	}
	if _, err = s.SendFrozen(ctx, "alice", in, "digest", message); err != nil || st.callCount() != 1 {
		t.Fatal("native receipt retried provider send", err, st.callCount())
	}
}
