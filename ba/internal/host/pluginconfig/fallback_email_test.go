package pluginconfig

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func emailFixture(t *testing.T) (*EmailService, *httptest.Server, *int, *int, *bool) {
	t.Helper()
	store, _, _ := fixture(t)
	for _, q := range []string{`CREATE TABLE users(id TEXT PRIMARY KEY,display_name TEXT)`, `INSERT INTO users VALUES('alice','Alice'),('bob','Bob')`, `CREATE TABLE fallback_email_identity(owner_id TEXT PRIMARY KEY,address TEXT UNIQUE NOT NULL)`, `CREATE TABLE fallback_email_delivery(owner_id TEXT,request_id TEXT,digest TEXT,payload TEXT,created_at BIGINT,provider_id TEXT,status TEXT,PRIMARY KEY(owner_id,request_id))`} {
		if _, e := store.DB.Exec(q); e != nil {
			t.Fatal(e)
		}
	}
	calls, status, lost := 0, 200, false
	accepted := map[string]string{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "GET" {
			fmt.Fprint(w, `{"last_event":"delivered"}`)
			return
		}
		calls++
		if status != 200 {
			w.WriteHeader(status)
			return
		}
		key := r.Header.Get("Idempotency-Key")
		if key == "" {
			t.Error("missing provider idempotency key")
		}
		id := accepted[key]
		if id == "" {
			id = fmt.Sprint("email-", len(accepted)+1)
			accepted[key] = id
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
	return service, server, &calls, &status, &lost
}
func TestFallbackEmailLostACKFreezesPayloadAcrossRestart(t *testing.T) {
	s, _, calls, status, lost := emailFixture(t)
	ctx := context.Background()
	key := "private-provider-key"
	if _, e := s.Configure(ctx, true, &key); e != nil {
		t.Fatal(e)
	}
	in := EmailInput{RequestID: "one", To: []string{"a@example.com"}, Subject: "主题", Body: "正文"}
	digest := EmailDigest(in)
	attachments := func() ([]EmailAttachment, error) { return []EmailAttachment{{"report.txt", "eA==", "text/plain"}}, nil }
	*lost = true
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
	original := r.Payload
	if _, e := s.Store.DB.Exec(`UPDATE users SET display_name='新姓名' WHERE id='alice'`); e != nil {
		t.Fatal(e)
	}
	identity, e := s.Identity(ctx, "alice")
	if e != nil || identity["name"] != "新姓名的助手" || !strings.Contains(p.Message["from"].(string), "Alice的助手") {
		t.Fatal("sender profile/freeze", identity, e)
	}
	// A later definitive refusal cannot erase a prior uncertain submission.
	*lost = false
	*status = 401
	if _, e := s.Send(ctx, "alice", in, digest, attachments); e == nil {
		t.Fatal("401 succeeded")
	}
	r, _ = s.row(ctx, "alice", "one")
	if r.Status != "uncertain" {
		t.Fatal(r.Status)
	}
	*status = 200
	restarted := &EmailService{Store: s.Store, HTTP: s.HTTP, Endpoint: s.Endpoint}
	result, e := restarted.Send(ctx, "alice", in, digest, func() ([]EmailAttachment, error) { t.Fatal("retry reread mutable attachments"); return nil, nil })
	if e != nil || result["status"] != "accepted" {
		t.Fatal(result, e)
	}
	r, _ = s.row(ctx, "alice", "one")
	if r.Payload != original {
		t.Fatal("retry changed frozen provider payload")
	}
	count := *calls
	if _, e = s.Send(ctx, "alice", in, digest, attachments); e != nil || *calls != count {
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
	s, _, calls, status, lost := emailFixture(t)
	ctx := context.Background()
	key := "key"
	_, _ = s.Configure(ctx, true, &key)
	now := time.Now()
	s.Now = func() time.Time { return now }
	in := EmailInput{RequestID: "retry", To: []string{"a@example.com"}, Subject: "主题", Body: "正文"}
	digest := EmailDigest(in)
	files := func() ([]EmailAttachment, error) { return nil, nil }
	*status = 401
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
	*status = 200
	if _, e = s.Send(ctx, "alice", in, digest, files); e != nil {
		t.Fatal(e)
	}
	r, _ = s.row(ctx, "alice", in.RequestID)
	fixed, _ := s.payload("alice", in.RequestID, r)
	if fixed.Key == old.Key || fixed.APIKey != key {
		t.Fatal("rejected retry did not use repaired configuration")
	}
	in.RequestID = "uncertain"
	*lost = true
	_, _ = s.Send(ctx, "alice", in, EmailDigest(in), files)
	count := *calls
	now = now.Add(23 * time.Hour)
	if _, e = s.Send(ctx, "alice", in, EmailDigest(in), files); e == nil || *calls != count {
		t.Fatal("unsafe expired retry", e)
	}
	_, _ = s.Configure(ctx, false, nil)
	if s.Available(ctx) {
		t.Fatal("disabled email available")
	}
	in.RequestID = "disabled"
	if _, e = s.Send(ctx, "alice", in, EmailDigest(in), files); e == nil || *calls != count {
		t.Fatal("disabled email submitted", e)
	}
}
