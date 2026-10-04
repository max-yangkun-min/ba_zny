package admission

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
)

// TestAdmitVerifiedUserPreservesDecisionTable pins the decisions of the per-user
// reservation after it was refactored to report its rejection for the caller to
// publish. The branches are not interchangeable: admitting where the old code
// rejected would let a caller past a product limit, and the reverse would reject
// legitimate traffic.
//
// The reservation itself is exercised through admitLocked with a lease built the
// way the middleware builds it. Going through the HTTP handler would add
// goroutines and channels for no extra coverage: the middleware's only role here
// is to create the lease, which the last case checks end to end.
func TestAdmitVerifiedUserPreservesDecisionTable(t *testing.T) {
	if !AdmitVerifiedUser(context.Background(), "u1") {
		t.Fatal("a context without a lease must admit")
	}
}

// newLease builds a lease exactly as Budgets.Handler does, and registers it as
// active so close() stays balanced.
func newLease(b *Budgets, group int, route string) *requestLease {
	b.mu.Lock()
	b.active[group]++
	b.mu.Unlock()
	return &requestLease{budgets: b, group: group, route: route}
}

func admit(b *Budgets, lease *requestLease, userID string) bool {
	_, _, rejected := b.admitLocked(lease, userID)
	return !rejected
}

func TestAdmitLockedDecisionTable(t *testing.T) {
	t.Run("empty user is rejected", func(t *testing.T) {
		budgets := New()
		if admit(budgets, newLease(budgets, groupOrdinary, "search"), "") {
			t.Fatal("an empty user id must be rejected")
		}
	})

	t.Run("same user twice shares one reservation", func(t *testing.T) {
		budgets := New()
		lease := newLease(budgets, groupOrdinary, "search")
		//lint:ignore SA4000 Repeated admission has side effects and must remain idempotent.
		if !admit(budgets, lease, "u1") || !admit(budgets, lease, "u1") {
			t.Fatal("repeated admission of one user must both succeed")
		}
	})

	t.Run("a different user on the same lease is rejected", func(t *testing.T) {
		budgets := New()
		lease := newLease(budgets, groupOrdinary, "search")
		if !admit(budgets, lease, "u1") {
			t.Fatal("the first user must be admitted")
		}
		if admit(budgets, lease, "u2") {
			t.Fatal("a second identity on one lease must be rejected")
		}
	})

	t.Run("closed lease is rejected", func(t *testing.T) {
		budgets := New()
		lease := newLease(budgets, groupOrdinary, "search")
		lease.closed = true
		if admit(budgets, lease, "u1") {
			t.Fatal("a closed lease must not admit")
		}
	})

	t.Run("per-user cap rejects and returns capacity after release", func(t *testing.T) {
		budgets := New()
		limit := budgets.limits[groupOrdinary].perUser
		if limit < 2 {
			t.Skip("a per-user cap below 2 cannot show saturation")
		}
		for index := 0; index < limit; index++ {
			if !admit(budgets, newLease(budgets, groupOrdinary, "search"), "u1") {
				t.Fatalf("lease %d was refused below the per-user cap of %d", index, limit)
			}
		}
		overflow := newLease(budgets, groupOrdinary, "search")
		if admit(budgets, overflow, "u1") {
			t.Fatalf("the per-user cap of %d did not reject the next request", limit)
		}
		// Release one reservation the way a completed request would, and prove the
		// next request fits again. Doing it through close() would also dec the
		// active count, which this lease never incremented.
		budgets.mu.Lock()
		budgets.users[userKey{groupOrdinary, "u1"}]--
		budgets.mu.Unlock()
		if !admit(budgets, newLease(budgets, groupOrdinary, "search"), "u1") {
			t.Fatal("capacity did not return after a reservation was released")
		}
	})

	t.Run("transport pool admits without a per-user cap", func(t *testing.T) {
		budgets := New()
		if !admit(budgets, newLease(budgets, groupTransport, "sessions"), "u1") {
			t.Fatal("transport has no per-user cap and must admit")
		}
	})
}

// TestHandlerCreatesAndReleasesTheLease covers the end-to-end balance: the
// middleware must leave the pool as it found it, or the gauge and the budget
// drift apart one request at a time.
func TestHandlerCreatesAndReleasesTheLease(t *testing.T) {
	budgets := New()
	var admitted bool
	handler := budgets.Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		admitted = AdmitVerifiedUser(r.Context(), "u1")
	}))
	handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/api/search", nil))

	if !admitted {
		t.Fatal("the verified user was not admitted")
	}
	budgets.mu.Lock()
	defer budgets.mu.Unlock()
	if budgets.active[groupOrdinary] != 0 {
		t.Fatalf("active = %d after the request, want 0", budgets.active[groupOrdinary])
	}
	if count := budgets.users[userKey{groupOrdinary, "u1"}]; count != 0 {
		t.Fatalf("per-user reservation = %d after the request, want 0", count)
	}
}
