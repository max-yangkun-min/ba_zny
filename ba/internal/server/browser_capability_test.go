package server

import (
	"context"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/sandboxcluster"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestBrowserDisabledResponseNeverHeals(t *testing.T) {
	fixture := newBrowserFixture(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(403)
		w.Write([]byte(`{"error":{"code":"BROWSER_DISABLED","source":"sandbox","retryable":false}}`))
	})
	fixture.handler.capability = func(context.Context, string) (browserCapability, error) {
		return browserCapability{Source: "sandbox"}, nil
	}
	healed := 0
	fixture.handler.heal = func(context.Context, serverapi.Lookup) (serverapi.BrowserHealResult, error) {
		healed++
		return serverapi.BrowserHealResult{Healed: true}, nil
	}
	fixture.handler.recover(context.Background(), serverapi.Lookup{UserID: "alice"})
	if healed != 0 {
		t.Fatal("disabled policy entered recovery")
	}
	req, _ := http.NewRequest("GET", fixture.server.URL+"/api/sessions/owned/browser/tabs", nil)
	req.Header.Set("Authorization", "Bearer owner")
	resp, err := fixture.server.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 403 || healed != 0 {
		t.Fatalf("terminal business denial lost: %d heals=%d", resp.StatusCode, healed)
	}
}
func TestBrowserCapabilityReadsControlWithoutPlacementOrNodeCall(t *testing.T) {
	calls := 0
	control := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if r.Method != "GET" || !strings.HasSuffix(r.URL.Path, "/browser-policy/new-user") || r.Header.Get("Authorization") != "Bearer metadata-token" {
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
		}
		w.Write([]byte(`{"enabled":false,"source":"global","reason":"BROWSER_DISABLED","revision":"policy"}`))
	}))
	defer control.Close()
	t.Setenv("BLADE_SANDBOX_CLUSTER_URL", control.URL)
	t.Setenv("BLADE_OS_SERVICE_TOKEN", "metadata-token")
	p, err := nodeBrowserCapability(context.Background(), control.Client(), sandboxcluster.Route{}, "new-user")
	if err != nil || p.Enabled || p.Source != "global" || calls != 1 {
		t.Fatalf("bad metadata %v %+v calls=%d", err, p, calls)
	}
}
