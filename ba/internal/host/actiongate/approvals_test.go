package actiongate

import (
	"context"
	"strings"
	"testing"
	"time"
)

func TestFrozenApprovalEncryptedIdempotentAndScoped(t *testing.T) {
	s := fixture(t)
	s.CipherKey = []byte(strings.Repeat("k", 32))
	ctx := context.Background()
	if err := s.Register(ctx, "owner", Origin{ID: "root", Kind: "external"}); err != nil {
		t.Fatal(err)
	}
	if err := s.Bind(ctx, "owner", "session", "request", []string{"root"}); err != nil {
		t.Fatal(err)
	}
	call := Call{Owner: "owner", Session: "session", Request: "request", Execution: "execution", ToolCall: "tool-call", Adapter: "connector", Source: "mail", Tool: "message_send", Arguments: map[string]any{"body": "private frozen mail"}, Preview: Preview{Title: "发送邮件", To: []string{"to@example.test"}, Body: "private frozen mail"}}
	pending, err := s.Check(ctx, call, "ask", true, false, nil, nil)
	if err != nil || pending == nil {
		t.Fatalf("pending: %+v %v", pending, err)
	}
	if pending.ExpiresAt-pending.CreatedAt != PendingLifetime.Milliseconds() {
		t.Fatal("pending lifetime must be 72h")
	}
	var encrypted string
	if err = s.DB.QueryRow("SELECT payload FROM connector_approvals WHERE id=?", pending.ID).Scan(&encrypted); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(encrypted, "private frozen mail") {
		t.Fatal("plaintext approval content stored")
	}
	// Later security facts do not rewrite a frozen call on a delivery retry.
	if err = s.MarkPrivate(ctx, "owner", "session", "request"); err != nil {
		t.Fatal(err)
	}
	again, err := s.Check(ctx, call, "ask", true, false, nil, nil)
	if err != nil || again.ID != pending.ID {
		t.Fatalf("retry changed frozen approval: %+v %v", again, err)
	}
	if _, err = s.Get(ctx, "other", pending.ID); err == nil {
		t.Fatal("cross-owner approval read")
	}
	call.Arguments["body"] = "changed after confirmation"
	if _, err = s.Check(ctx, call, "ask", true, false, nil, nil); err == nil {
		t.Fatal("retry replaced frozen arguments")
	}
	got, err := s.Get(ctx, "owner", pending.ID)
	if err != nil || got.Call.Arguments["body"] != "private frozen mail" {
		t.Fatalf("frozen content changed: %+v %v", got, err)
	}
	call.InnerCall = "inner-2"
	if _, err = s.Check(ctx, call, "ask", true, false, nil, nil); err != nil {
		t.Fatal(err)
	}
	var n int
	if err = s.DB.QueryRow("SELECT count(*) FROM connector_approvals").Scan(&n); err != nil || n != 2 {
		t.Fatal(n, err)
	}
	if PendingLifetime != 3*24*time.Hour {
		t.Fatal("unexpected expiry")
	}
}

func TestOwnerOriginRequiresAuthenticatedPreparedDelivery(t *testing.T) {
	s := fixture(t)
	s.CipherKey = []byte(strings.Repeat("k", 32))
	ctx := context.Background()
	if err := s.Register(ctx, "owner", Origin{ID: "owner-command", Kind: "owner"}); err != nil {
		t.Fatal(err)
	}
	if err := s.Bind(ctx, "owner", "session", "known-request", []string{"owner-command"}); err != nil {
		t.Fatal(err)
	}
	// A runtime caller can repeat a visible request ID. That is not proof that
	// this execution consumed the trusted backend's immutable prepared input.
	pending, err := s.Check(ctx, Call{Owner: "owner", Session: "session", Request: "known-request", Execution: "different-execution", ToolCall: "call", Adapter: "connector", Source: "mail", Tool: "message_send", Arguments: map[string]any{"body": "untrusted new input"}}, "allow", true, false, nil, nil)
	if err != nil || pending == nil {
		t.Fatalf("unverified request ID acquired owner privileges: pending=%+v error=%v", pending, err)
	}
}

func TestInteractivePreparedRootDoesNotReplaceExternalBinding(t *testing.T) {
	s := fixture(t)
	ctx := context.Background()
	if e := s.ConfirmOwnerPrepared(ctx, s.DB, "owner", "s", "web-input", "web-item"); e != nil {
		t.Fatal(e)
	}
	root, e := s.Resolve(ctx, "owner", "s", "web-input")
	if e != nil || root.External {
		t.Fatal(root, e)
	}
	if e = s.Register(ctx, "owner", Origin{ID: "external", Kind: "external"}); e != nil {
		t.Fatal(e)
	}
	if e = s.Bind(ctx, "owner", "s2", "external-input", []string{"external"}); e != nil {
		t.Fatal(e)
	}
	if e = s.ConfirmOwnerPrepared(ctx, s.DB, "owner", "s2", "external-input", "item"); e != nil {
		t.Fatal(e)
	}
	source, e := s.Resolve(ctx, "owner", "s2", "external-input")
	if e != nil || !source.External {
		t.Fatal("interactive producer laundered external binding", source, e)
	}
}

func TestCoConsumedInputsKeepAllFlatRootsAndSharePrivateReads(t *testing.T) {
	s := fixture(t)
	ctx := context.Background()
	for _, o := range []Origin{{ID: "owner-root", Kind: "owner"}, {ID: "external-root", Kind: "external", Material: "trigger only", Places: []Place{{Connector: "feishu", Connection: "conn", Conversation: "chat"}}}} {
		if e := s.Bind(ctx, "owner", "s", o.ID, []string{o.ID}, o); e != nil {
			t.Fatal(e)
		}
		if e := s.ConfirmPrepared(ctx, s.DB, "owner", "s", o.ID, o.ID); e != nil {
			t.Fatal(e)
		}
	}
	for _, r := range []string{"owner-root", "external-root", "unknown"} {
		if r != "unknown" {
			if _, e := s.DB.Exec(`INSERT INTO prepared_chat_requests VALUES('s',?,?,'{}')`, r, r); e != nil {
				t.Fatal(e)
			}
		}
		if _, e := s.DB.Exec(`INSERT INTO queued_chat_messages VALUES(?,'s',?,NULL,'shared-run')`, r, r); e != nil {
			t.Fatal(e)
		}
	}
	source, e := s.ResolveInvocation(ctx, "owner", "s", "owner-root", "shared-run")
	if e != nil || !source.Bound || !source.External || !source.Unresolved || len(source.Materials) != 1 {
		t.Fatal("batch laundered external input", source, e)
	}
	roots, e := s.ExecutionOrigins(ctx, "owner", "s", "shared-run")
	if e != nil || len(roots) != 3 {
		t.Fatal("derived input lost unknown root", roots, e)
	}
	if e = s.MarkPrivate(ctx, "owner", "s", "owner-root", "shared-run"); e != nil {
		t.Fatal(e)
	}
	for _, r := range []string{"owner-root", "external-root"} {
		resolved, e := s.Resolve(ctx, "owner", "s", r)
		if e != nil || !resolved.Private {
			t.Fatal("co-consumed root lost private read", r, resolved, e)
		}
	}
	forged, e := s.ResolveInvocation(ctx, "owner", "s", "other-request", "shared-run")
	if e != nil || forged.Bound || !forged.External {
		t.Fatal("unconsumed request acquired authority", forged, e)
	}
}
