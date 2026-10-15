package serverapi

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestWorkerPoolSurvivesRetirementWithoutReplayingHTTP(t *testing.T) {
	key := make([]byte, 32)
	var calls atomic.Int32
	alive := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Header.Get("Authorization") != "Bearer "+strings.Repeat("00", 32) {
			t.Error("missing auth")
		}
		body, _ := io.ReadAll(r.Body)
		if string(body) != "pdf-stream" {
			t.Errorf("body %q", body)
		}
		io.WriteString(w, `{"ok":true}`)
	}))
	defer alive.Close()
	dead := httptest.NewServer(http.NotFoundHandler())
	dead.Close()
	c, err := NewPool([]string{dead.URL, alive.URL}, key)
	if err != nil {
		t.Fatal(err)
	}
	var out map[string]any
	if err = c.postBinary(context.Background(), "/internal/runner/pdf", strings.NewReader("pdf-stream"), 10, nil, &out); err != nil || out["ok"] != true || calls.Load() != 1 {
		t.Fatalf("%v %v calls=%d", out, err, calls.Load())
	}

	var accepted atomic.Int32
	lost := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		accepted.Add(1)
		io.Copy(io.Discard, r.Body)
		conn, _, _ := w.(http.Hijacker).Hijack()
		conn.Close()
	}))
	defer lost.Close()
	c, err = NewPool([]string{lost.URL, alive.URL}, key)
	if err != nil {
		t.Fatal(err)
	}
	err = c.post(context.Background(), "/internal/runner/prepare", map[string]string{"input": "one"}, &out)
	if err == nil || accepted.Load() != 1 || calls.Load() != 1 {
		t.Fatalf("uncertain request replayed: %v accepted=%d other=%d", err, accepted.Load(), calls.Load())
	}
}

func TestPrivateQueryProxyKeepsCapabilitiesAndGoCallsAtTheirAuthority(t *testing.T) {
	var pooled, stable, goCalls atomic.Int32
	handler := func(count *atomic.Int32) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			count.Add(1)
			json.NewEncoder(w).Encode(map[string]bool{"ok": true})
		}
	}
	worker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.RequestURI() != "/internal/runner/prepare?value=%2F&raw=a;b" || r.Header.Get("Authorization") != "Bearer service-key" {
			t.Errorf("pooled request changed: %s %q", r.URL.RequestURI(), r.Header.Get("Authorization"))
		}
		handler(&pooled).ServeHTTP(w, r)
	}))
	defer worker.Close()
	retained := httptest.NewServer(handler(&stable))
	defer retained.Close()
	c, err := NewPool([]string{worker.URL}, make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	proxy, err := c.PythonHandler(retained.URL)
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"/internal/runner/prepare?value=%2F&raw=a;b", "/internal/runner/session-maintenance", "/internal/daemon/rpc"} {
		w := httptest.NewRecorder()
		request := httptest.NewRequest("POST", path, strings.NewReader("{}"))
		request.Header.Set("Authorization", "Bearer service-key")
		proxy.ServeHTTP(w, request)
		if w.Code != 200 {
			t.Fatal(w.Code)
		}
	}
	goServer := httptest.NewServer(handler(&goCalls))
	defer goServer.Close()
	gateway := *c
	gateway.baseURL = goServer.URL
	var out any
	if err = gateway.post(context.Background(), "/api/internal/runner/plugins/list", nil, &out); err != nil {
		t.Fatal(err)
	}
	if pooled.Load() != 1 || stable.Load() != 2 || goCalls.Load() != 1 {
		t.Fatalf("pooled=%d stable=%d go=%d", pooled.Load(), stable.Load(), goCalls.Load())
	}
}
