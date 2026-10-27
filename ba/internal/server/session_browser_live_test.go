//go:build integration

package server

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
	"github.com/gorilla/websocket"
)

// Uses an explicitly supplied isolated BSS; never starts, stops, or creates a sandbox.
func TestBrowserLiveBSS(t *testing.T) {
	file := os.Getenv("BA_BROWSER_LIVE_INFO")
	if file == "" {
		t.Skip("set BA_BROWSER_LIVE_INFO to isolated BSS info.json")
	}
	var info struct{ GRPC, Panel, Subject, Token string }
	data, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(data, &info); err != nil {
		t.Fatal(err)
	}
	t.Setenv("BLADE_SANDBOX_CLUSTER_URL", "")
	t.Setenv("BLADE_SERVICE_SANDBOX_URL", info.GRPC)
	t.Setenv("BLADE_SERVICE_SANDBOX_PANEL_URL", info.Panel)
	t.Setenv("BLADE_SANDBOX_SERVICE_TOKEN", info.Token)
	f := newBrowserFixture(t, func(http.ResponseWriter, *http.Request) { t.Error("unexpected fake panel") })
	if _, err := f.db.Exec(`CREATE TABLE oauth_accounts(user_id TEXT,provider TEXT,provider_user_id TEXT);INSERT INTO oauth_accounts VALUES('alice','casdoor',?)`, info.Subject); err != nil {
		t.Fatal(err)
	}
	configureSessionBrowser(f.handler, f.db, false, NewPublicConfigHandler(&fakePublicConfigAssets{config: bladeauth.PublicConfig{}}), nil)
	f.handler.heal = func(context.Context, serverapi.Lookup) (serverapi.BrowserHealResult, error) {
		t.Error("normal transport called Python")
		return serverapi.BrowserHealResult{}, nil
	}
	if os.Getenv("BA_BROWSER_LIVE_DORMANT") == "1" {
		for i := 0; i < 2; i++ {
			if code, _, body := f.request(t, "GET", "/api/sessions/owned/browser/health?ensure=1", "owner", ""); code != 410 {
				t.Fatalf("dormant health %d %s", code, body)
			}
		}
		return
	}
	start := time.Now()
	for i := 0; i < 10; i++ {
		if code, _, body := f.request(t, "GET", "/api/sessions/owned/browser/health?ensure=1", "owner", ""); code != 200 {
			t.Fatalf("health %d %s", code, body)
		}
	}
	t.Logf("10 authenticated Go→BSS→browserd health requests: %s (each one Lookup plus File.ReadFile)", time.Since(start))
	code, _, body := f.request(t, "POST", "/api/sessions/owned/browser/tabs", "owner", `{"url":"data:text/html,<h1>Go Browser Smoke</h1>"}`)
	var tab struct {
		Data struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if code != 200 || json.Unmarshal([]byte(body), &tab) != nil || tab.Data.ID == "" {
		t.Fatalf("create %d %s", code, body)
	}
	defer f.request(t, "DELETE", "/api/sessions/owned/browser/tabs/"+tab.Data.ID, "owner", "")
	if code, _, body = f.request(t, "GET", "/api/sessions/owned/browser/tabs", "owner", ""); code != 200 || !strings.Contains(body, tab.Data.ID) {
		t.Fatalf("tabs %d %s", code, body)
	}
	for _, controller := range []string{"live-a", "live-b"} {
		if code, _, body = f.request(t, "POST", "/api/sessions/owned/browser/manual-control/start?controller="+controller, "owner", ""); code != 200 {
			t.Fatalf("start %d %s", code, body)
		}
	}
	target, err := f.handler.resolve(context.Background(), "alice")
	if err != nil {
		t.Fatal(err)
	}
	active := func(want bool) {
		t.Helper()
		req, _ := http.NewRequest("GET", target.base+"/manual-control/status?session=owned", nil)
		req.Header = target.headers.Clone()
		res, err := f.handler.http.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		var state struct {
			Data struct {
				Active bool `json:"active"`
			} `json:"data"`
		}
		if json.NewDecoder(res.Body).Decode(&state) != nil || state.Data.Active != want {
			t.Fatalf("manual status %+v want %v", state, want)
		}
	}
	for i, controller := range []string{"live-a", "live-b"} {
		if code, _, body = f.request(t, "POST", "/api/sessions/owned/browser/manual-control/stop?controller="+controller, "owner", ""); code != 200 {
			t.Fatalf("stop %d %s", code, body)
		}
		active(i == 0)
	}
	wsURL := "ws" + strings.TrimPrefix(f.server.URL, "http") + "/api/sessions/owned/browser/stream?token=owner&session=forged&target=" + tab.Data.ID
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, http.Header{"Origin": {"http://client.invalid"}})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.SetReadDeadline(time.Now().Add(15 * time.Second))
	for {
		kind, frame, err := conn.ReadMessage()
		if err != nil {
			t.Fatal(err)
		}
		if kind == websocket.BinaryMessage && len(frame) > 0 {
			t.Logf("Go WS real Chromium binary frame: %d bytes", len(frame))
			break
		}
	}
}
