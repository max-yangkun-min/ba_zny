package server

import (
	"context"
	"database/sql"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/userprefs"
)

func exampleCoordinator(t *testing.T) *exampleImportCoordinator {
	t.Helper()
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(`CREATE TABLE user_preferences(user_id TEXT,"key" TEXT,value TEXT,updated_at TEXT,PRIMARY KEY(user_id,"key"))`); err != nil {
		t.Fatal(err)
	}
	return &exampleImportCoordinator{preferences: userprefs.NewStore(db, false), workspace: t.TempDir(), baseURL: "http://python.invalid", retryAfter: map[string]time.Time{}, now: time.Now}
}
func TestExampleImportSingleflightAndStoredCompletion(t *testing.T) {
	c := exampleCoordinator(t)
	var calls atomic.Int32
	entered := make(chan struct{})
	release := make(chan struct{})
	c.client = &http.Client{Transport: fixtureRoundTrip(func(r *http.Request) (*http.Response, error) {
		if r.URL.Path != "/internal/examples/ensure" || !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ") {
			t.Error("invalid internal call")
		}
		calls.Add(1)
		close(entered)
		<-release
		if err := c.preferences.SetPreference(r.Context(), "u1", "examples_imported_at", "done"); err != nil {
			t.Error(err)
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"ok":true}`))}, nil
	})}
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := c.ensure(context.Background(), "u1"); err != nil {
				t.Error(err)
			}
		}()
	}
	<-entered
	close(release)
	wg.Wait()
	if err := c.ensure(context.Background(), "u1"); err != nil {
		t.Fatal(err)
	}
	if calls.Load() != 1 {
		t.Fatalf("calls=%d", calls.Load())
	}
}
func TestExampleImportFailureCooldownAndRecovery(t *testing.T) {
	c := exampleCoordinator(t)
	now := time.Unix(100, 0)
	c.now = func() time.Time { return now }
	calls := 0
	c.client = &http.Client{Transport: fixtureRoundTrip(func(r *http.Request) (*http.Response, error) {
		calls++
		status := 500
		if calls > 1 {
			status = 200
			if err := c.preferences.SetPreference(r.Context(), "u1", "examples_imported_at", "done"); err != nil {
				t.Fatal(err)
			}
		}
		return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader(""))}, nil
	})}
	if err := c.ensure(context.Background(), "u1"); err == nil {
		t.Fatal("expected initial failure")
	}
	now = now.Add(59 * time.Second)
	if err := c.ensure(context.Background(), "u1"); err != nil {
		t.Fatal(err)
	}
	if calls != 1 {
		t.Fatal("retried inside cooldown")
	}
	now = now.Add(time.Second)
	if err := c.ensure(context.Background(), "u1"); err != nil {
		t.Fatal(err)
	}
	if calls != 2 {
		t.Fatal("did not retry after cooldown")
	}
	if err := c.ensure(context.Background(), "u1"); err != nil {
		t.Fatal(err)
	}
	if calls != 2 {
		t.Fatal("retried completed import")
	}
}
func TestExampleImportFailureStillReturnsSessionList(t *testing.T) {
	h := NewSessionHandler(sessionHandlerDB(t), sessionHandlerAuth(t, "u1"))
	h.SetExampleImporter(func(context.Context, string) error { return errors.New("python unavailable") })
	response := httptest.NewRecorder()
	h.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/sessions", nil))
	if response.Code != 200 {
		t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
	}
}
