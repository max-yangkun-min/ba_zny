package server

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

func TestNativeRouterChargesVerifiedUserAndReleasesOnCancellation(t *testing.T) {
	for _, remote := range []bool{false, true} {
		t.Run(fmt.Sprintf("owner=%v", remote), func(t *testing.T) {
			testNativeUserAdmission(t, remote, true)
		})
	}
	t.Run("owner-disabled", func(t *testing.T) {
		testNativeUserAdmission(t, false, false)
	})
}

func testNativeUserAdmission(t *testing.T, remote, ownerRouting bool) {
	var verifies atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		verifies.Add(1)
		user := "flood"
		if r.Header.Get("Authorization") == "Bearer other" {
			user = "other"
		}
		_, _ = fmt.Fprintf(w, `{"user_id":%q}`, user)
	}))
	defer upstream.Close()
	client, _ := auth.NewClient(upstream.URL, upstream.Client(), 0)
	entered := make(chan struct{}, 20)
	var block atomic.Bool
	block.Store(true)
	handler := auth.RequireAuthenticated(client, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user, _ := auth.UserIDFromContext(r.Context())
		if user == "flood" && block.Load() {
			entered <- struct{}{}
			<-r.Context().Done()
		}
		w.WriteHeader(204)
	}))
	table := []route{{
		path: "/api/sessions/owned/work", methods: []string{http.MethodGet}, handler: handler,
	}}
	database := newSessionRouteTestDB(t)
	owner := &sessionOwnerProxy{db: database, driver: sessions.SQLite, currentURL: "http://source"}
	if remote {
		target := httptest.NewServer(routerWithRoutesPolicy(table, nil, false))
		defer target.Close()
		if _, err := database.Exec("INSERT INTO session_service_routes VALUES (?, ?)", "owned", target.URL); err != nil {
			t.Fatal(err)
		}
	}
	if !ownerRouting {
		owner.currentURL = ""
	}
	router := routerWithOwner(table, nil, false, owner)
	completed := make(chan struct{}, 20)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Test-Held") == "true" {
			defer func() { completed <- struct{}{} }()
		}
		router.ServeHTTP(w, r)
	}))
	defer server.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var pending sync.WaitGroup
	for i := 0; i < 20; i++ {
		pending.Add(1)
		go func() {
			defer pending.Done()
			r, _ := http.NewRequestWithContext(ctx, "GET", server.URL+"/api/sessions/owned/work", nil)
			r.Header.Set("Authorization", "Bearer flood")
			r.Header.Set("X-Test-Held", "true")
			if response, err := server.Client().Do(r); err == nil {
				response.Body.Close()
			}
		}()
	}
	for i := 0; i < 20; i++ {
		select {
		case <-entered:
		case <-time.After(2 * time.Second):
			t.Fatal("normal cold-login window did not enter")
		}
	}
	request := func(token string) int {
		t.Helper()
		r, _ := http.NewRequest("GET", server.URL+"/api/sessions/owned/work", nil)
		r.Header.Set("Authorization", token)
		r.Header.Set("X-User-ID", "other") // Caller-supplied identity cannot escape the quota.
		r.Header.Set("Connection", "Upgrade")
		r.Header.Set("Upgrade", "websocket") // Nor can a non-stream route change its pool.
		response, err := server.Client().Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		return response.StatusCode
	}
	if status := request("Bearer flood"); status != 429 {
		t.Fatalf("flood escaped user quota: status=%d", status)
	}
	if status := request("Bearer other"); status != 204 {
		t.Fatalf("another user lost capacity: status=%d", status)
	}
	if verifies.Load() != 22 {
		t.Fatalf("budget added authentication calls: %d", verifies.Load())
	}
	block.Store(false)
	cancel()
	pending.Wait()
	for i := 0; i < 20; i++ {
		select {
		case <-completed:
		case <-time.After(2 * time.Second):
			t.Fatal("cancelled server request did not release its lifecycle")
		}
	}
	// A successful new request proves both global and per-user reservations released.
	if status := request("Bearer flood"); status != 204 {
		t.Fatalf("cancelled work retained capacity: status=%d", status)
	}
}
