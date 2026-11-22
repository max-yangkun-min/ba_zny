package hubclient

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func TestSearchSkillsDoesNotFollowRedirectAndCancelsRequest(t *testing.T) {
	started, cancelled := make(chan struct{}), make(chan struct{})
	var redirected atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/redirected" {
			redirected.Store(true)
			return
		}
		if r.URL.Path != "/api/skills/search" || r.URL.Query().Get("limit") != "15" ||
			r.Header.Get("Authorization") != "Bearer test-token" {
			t.Error("wrong Hub request")
		}
		if r.URL.Query().Get("q") == "redirect" {
			http.Redirect(w, r, "/redirected", http.StatusFound)
			return
		}
		close(started)
		<-r.Context().Done()
		close(cancelled)
	}))
	defer server.Close()
	t.Setenv("BLADE_SERVICE_HUB_URL", " "+server.URL+"/ ")
	client, err := FromEnv()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if _, err := client.SearchSkills(ctx, "test-token", "redirect", 15); err == nil || redirected.Load() {
		t.Fatalf("search followed a redirect: %v", err)
	}
	req, stop := context.WithCancel(ctx)
	defer stop()
	result := make(chan error, 1)
	go func() {
		_, err := client.SearchSkills(req, "test-token", "cancel", 15)
		result <- err
	}()
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("search did not reach Hub")
	}
	stop()
	if err := <-result; !errors.Is(err, context.Canceled) {
		t.Fatalf("search cancellation: %v", err)
	}
	select {
	case <-cancelled:
	case <-ctx.Done():
		t.Fatal("Hub request was left running")
	}
}

func TestDownloadValidatesSegmentsAndSize(t *testing.T) {
	var calls atomic.Int32
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.URL.Path != "/api/hooks/guard/download" {
			t.Errorf("unexpected download path %q", r.URL.Path)
		}
		w.Header().Set("Content-Length", "52428801")
		w.WriteHeader(http.StatusOK)
	}))
	defer hub.Close()
	t.Setenv("BLADE_SERVICE_HUB_URL", hub.URL)
	client, err := FromEnv()
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"../guard", "%2f", "a/b", ".hidden", "."} {
		if _, err := client.Download(t.Context(), "token", "hooks", name); err == nil {
			t.Fatalf("invalid path accepted: %q", name)
		}
	}
	if calls.Load() != 0 {
		t.Fatal("invalid name made a request")
	}
	if _, err := client.Download(t.Context(), "token", "hooks", "guard"); err == nil || calls.Load() != 1 {
		t.Fatalf("oversize download accepted: %v", err)
	}
}

func TestInstalledHonorsSSLVerify(t *testing.T) {
	hub := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"hooks":[]}`))
	}))
	defer hub.Close()
	t.Setenv("BLADE_SERVICE_HUB_URL", hub.URL)
	for _, verify := range []string{"false", "true"} {
		t.Setenv("SSL_VERIFY", verify)
		client, err := FromEnv()
		if err != nil {
			t.Fatal(err)
		}
		_, err = client.Installed(t.Context(), "token")
		if (err != nil) != (verify == "true") {
			t.Fatalf("SSL_VERIFY=%s: %v", verify, err)
		}
	}
}
