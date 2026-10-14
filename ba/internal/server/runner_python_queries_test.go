package server

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
)

func TestProductionRunnerQueriesUseSinglePrivateListener(t *testing.T) {
	key := make([]byte, 32)
	var calls atomic.Int32
	worker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.URL.Path != "/internal/runner/prepare-chat-input" && r.URL.Path != "/internal/runner/pdf" && r.URL.Path != "/internal/runner/prepare" {
			t.Errorf("query path changed: %s", r.URL.Path)
		}
		if r.Header.Get("Authorization") != serviceauth.Bearer(key) {
			t.Error("service credential lost")
		}
		if r.URL.Path == "/internal/runner/pdf" {
			body, _ := io.ReadAll(r.Body)
			if string(body) != "binary-pdf-stream" {
				t.Errorf("binary body changed: %q", body)
			}
		}
		if r.URL.Path == "/internal/runner/prepare" {
			io.WriteString(w, `{"spec":{"session_id":"s1","user_id":"u","model":"m","start_reason":"manual-compaction"}}`)
			return
		}
		json.NewEncoder(w).Encode(map[string]bool{"ok": true})
	}))
	defer worker.Close()
	query, err := serverapi.NewPool([]string{worker.URL}, key)
	if err != nil {
		t.Fatal(err)
	}
	runnerMux := http.NewServeMux()
	if _, err = registerRunnerPythonQueries(runnerMux, query, worker.URL); err != nil {
		t.Fatal(err)
	}
	var goCalls atomic.Int32
	runnerMux.HandleFunc("POST /api/internal/runner/plugins/run", func(w http.ResponseWriter, r *http.Request) {
		goCalls.Add(1)
		io.WriteString(w, `{"output":"go-owned"}`)
	})
	internalMux := http.NewServeMux()
	internalMux.Handle("/api/internal/runner/", runnerServiceAuth(key, runnerMux))
	upstream, _ := url.Parse(worker.URL)
	public := routerWithRoutesPolicy(nil, httputil.NewSingleHostReverseProxy(upstream), false)
	// Exactly the production shape: one main listener, no --internal-listen.
	handler := gatewayListenerHandler(loopbackMCPHandler(internalMux), public)
	gateway := httptest.NewServer(handler)
	defer gateway.Close()
	client, err := serverapi.NewGateway(gateway.URL, key)
	if err != nil {
		t.Fatal(err)
	}
	var out map[string]bool
	if err = client.PrepareChatInput(context.Background(), map[string]string{"session_id": "s1"}, &out); err != nil || !out["ok"] {
		t.Fatalf("production query failed: %+v %v", out, err)
	}
	prepared, err := client.PrepareRun(context.Background(), serverapi.Lookup{SessionID: "s1", UserID: "u"})
	if err != nil || prepared.Spec.Model != "m" {
		t.Fatalf("runner preparation failed: %+v %v", prepared, err)
	}
	plugin, err := client.RunPlugin(context.Background(), serverapi.Lookup{SessionID: "s1", UserID: "u"}, map[string]any{"source": "plugin:test", "tool": "hello", "arguments": map[string]any{}})
	if err != nil || plugin.Output != "go-owned" || goCalls.Load() != 1 {
		t.Fatalf("Go query entered Python prefix: %+v %v", plugin, err)
	}
	path := serverapi.GatewayPythonPrefix + "/internal/runner/pdf"
	req, _ := http.NewRequest("POST", gateway.URL+path, strings.NewReader("binary-pdf-stream"))
	req.Header.Set("Authorization", serviceauth.Bearer(key))
	response, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != 200 || calls.Load() != 3 {
		t.Fatalf("stream query status=%d calls=%d", response.StatusCode, calls.Load())
	}
	for _, test := range []struct {
		path, remote, token string
		status              int
	}{
		{path, "127.0.0.1:1234", "", 401},
		{path, "127.0.0.1:1234", "Bearer user-token", 401},
		{path, "198.51.100.1:1234", serviceauth.Bearer(key), 404},
		{"/internal/runner/prepare", "127.0.0.1:1234", serviceauth.Bearer(key), 404},
	} {
		request := httptest.NewRequest("POST", test.path, strings.NewReader("{}"))
		request.RemoteAddr = test.remote
		request.Header.Set("Authorization", test.token)
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, request)
		if w.Code != test.status {
			t.Fatalf("path=%s remote=%s status=%d want=%d", test.path, test.remote, w.Code, test.status)
		}
	}
	if calls.Load() != 3 {
		t.Fatal("private query leaked through public/unauthorized route")
	}
}
