package main

import (
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

func TestBrowserCapabilityChecksBrokerForExistingDaemon(t *testing.T) {
	dir := t.TempDir()
	listener, err := net.Listen("unix", filepath.Join(dir, "browser-auth.sock"))
	if err != nil {
		t.Fatal(err)
	}
	var mode atomic.Int32
	mode.Store(200)
	var calls atomic.Int32
	broker := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.URL.Path != "/authorize" || r.Header.Get("X-Browserd-Token") != "runtime-token" {
			t.Error("missing runtime credential")
		}
		w.WriteHeader(int(mode.Load()))
		_ = json.NewEncoder(w).Encode(map[string]any{"expires_at": time.Now().Add(20 * time.Second).UTC().Format(time.RFC3339Nano)})
	})}
	go broker.Serve(listener)
	defer broker.Close()
	reached := 0
	gate := requireBrowserCapability(filepath.Join(dir, "browser.sock"), "runtime-token", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { reached++; w.WriteHeader(204) }))
	for _, code := range []int{200, 403, 503, 200} {
		mode.Store(int32(code))
		response := httptest.NewRecorder()
		gate.ServeHTTP(response, httptest.NewRequest("GET", "/health?ensure=1", nil))
		wanted := code
		if code == 200 {
			wanted = 204
		}
		if response.Code != wanted {
			t.Fatalf("got %d want %d: %s", response.Code, wanted, response.Body.String())
		}
	}
	if calls.Load() != 4 || reached != 2 {
		t.Fatalf("broker calls=%d reached=%d", calls.Load(), reached)
	}
}
