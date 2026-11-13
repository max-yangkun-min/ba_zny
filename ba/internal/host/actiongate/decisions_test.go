package actiongate

import (
	"context"
	"strings"
	"testing"
	"time"
)

func pendingFixture(t *testing.T) (*Store, Approval) {
	t.Helper()
	s := fixture(t)
	s.CipherKey = []byte(strings.Repeat("k", 32))
	a, e := s.Check(context.Background(), Call{Owner: "owner", Session: "s", Request: "r", Execution: "e", ToolCall: "t", Adapter: "connector", Source: "mail", Tool: "message_send", Arguments: map[string]any{"body": "frozen"}}, "ask", true, false, nil, nil)
	if e != nil {
		t.Fatal(e)
	}
	return s, *a
}
func TestOwnerDecisionFrozenAndSingleClaim(t *testing.T) {
	s, a := pendingFixture(t)
	ctx := context.Background()
	now := time.Now()
	decision := Decision{Revision: a.Revision, Digest: a.Digest, Request: "message-1", Approve: true}
	if _, e := s.Decide(ctx, "owner", "parent", a.ID, decision, now); e == nil {
		t.Fatal("parent approved")
	}
	wrong := decision
	wrong.Digest = "changed"
	if _, e := s.Decide(ctx, "owner", "owner", a.ID, wrong, now); e == nil {
		t.Fatal("changed digest approved")
	}
	approved, e := s.Decide(ctx, "owner", "owner", a.ID, decision, now)
	if e != nil || approved.State != "approved" {
		t.Fatal(approved, e)
	}
	if _, e = s.Decide(ctx, "owner", "owner", a.ID, decision, now); e != nil {
		t.Fatal("idempotent decision", e)
	}
	wrong = decision
	wrong.Approve = false
	wrong.Request = "message-2"
	if _, e = s.Decide(ctx, "owner", "owner", a.ID, wrong, now); e == nil {
		t.Fatal("reversed decision")
	}
	claimed, e := s.Claim(ctx, "owner", a.ID, "connector", now)
	if e != nil || claimed == nil || claimed.DispatchID == "" {
		t.Fatal(claimed, e)
	}
	if again, e := s.Claim(ctx, "owner", a.ID, "connector", now); e != nil || again != nil {
		t.Fatal("claimed twice", again, e)
	}
	if e = s.StartRemote(ctx, *claimed); e != nil {
		t.Fatal(e)
	}
	if e = s.Finish(ctx, *claimed, "succeeded", []byte(`{"receipt":"actual"}`), ""); e != nil {
		t.Fatal(e)
	}
	final, e := s.Get(ctx, "owner", a.ID)
	if e != nil || final.State != "succeeded" || !strings.Contains(string(final.Result), "actual") {
		t.Fatal(final, e)
	}
}
func TestExpiredApprovalCannotExecute(t *testing.T) {
	s, a := pendingFixture(t)
	ctx := context.Background()
	result, e := s.Decide(ctx, "owner", "owner", a.ID, Decision{Revision: a.Revision, Digest: a.Digest, Request: "late", Approve: true}, time.UnixMilli(a.ExpiresAt).Add(time.Second))
	if e != nil || result.State != "expired" {
		t.Fatal(result, e)
	}
	if claim, e := s.Claim(ctx, "owner", a.ID, "connector", time.Now()); e != nil || claim != nil {
		t.Fatal(claim, e)
	}
}

func TestWorkDoesNotPollUnexpiredPendingActions(t *testing.T) {
	s, a := pendingFixture(t)
	ctx := context.Background()
	work, e := s.Work(ctx, "connector")
	if e != nil || len(work) != 0 {
		t.Fatal("unexpired pending is not executable work", work, e)
	}
	if _, e = s.DB.Exec("UPDATE connector_approvals SET expires_at=0 WHERE id=?", a.ID); e != nil {
		t.Fatal(e)
	}
	work, e = s.Work(ctx, "connector")
	if e != nil || len(work) != 1 {
		t.Fatal("expired pending needs durable expiry", work, e)
	}
}
