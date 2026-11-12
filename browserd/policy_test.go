package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestManagedBrowserPolicyBlocksBeforeHandlerAndDoesNotHeal(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("BROWSERD_SOCKET_PATH", filepath.Join(dir, "browser.sock"))
	path := filepath.Join(dir, "browser.policy")
	called := 0
	h := withBrowserPolicy(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { called++; w.WriteHeader(204) }))
	for _, test := range []struct {
		policy string
		status int
	}{{`{"enabled":false,"source":"sandbox"}`, 403}, {`{"source":"global"}`, 503}, {`{"enabled":true,"source":"sandbox"}`, 204}} {
		if err := os.WriteFile(path, []byte(test.policy), 0600); err != nil {
			t.Fatal(err)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("GET", "/tabs", nil))
		if w.Code != test.status {
			t.Fatalf("%s => %d", test.policy, w.Code)
		}
		if test.status == 403 && (!strings.Contains(w.Body.String(), `"retryable":false`) || requireManagedBrowser() == nil) {
			t.Fatalf("disabled browser accepted %s", w.Body)
		}
	}
	if called != 1 {
		t.Fatalf("denied request reached handler: %d", called)
	}
	os.Remove(path)
	if requireManagedBrowser() == nil {
		t.Fatal("missing managed policy allowed startup")
	}
}
