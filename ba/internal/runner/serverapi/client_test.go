package serverapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestClientAuthenticatesAndDoesNotRetry(t *testing.T) {
	key := make([]byte, 32)
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Header.Get("Authorization") != "Bearer "+strings.Repeat("00", 32) {
			t.Error("missing service authentication")
		}
		var lookup Lookup
		if err := json.NewDecoder(r.Body).Decode(&lookup); err != nil || lookup.SessionID != "session-1" || lookup.UserID != "alice" {
			t.Fatalf("lookup=%#v err=%v", lookup, err)
		}
		if r.URL.Path == "/internal/runner/prepare" && calls.Load() == 1 {
			w.Write([]byte(`{"spec":{"session_id":"session-1","user_id":"alice","model":"m","message":{"role":"user","content":"hi"}}}`))
		} else {
			http.Error(w, "unavailable", http.StatusServiceUnavailable)
		}
	}))
	defer server.Close()
	client, err := New(server.URL, key)
	if err != nil {
		t.Fatal(err)
	}
	lookup := Lookup{SessionID: "session-1", UserID: "alice"}
	prepared, err := client.PrepareRun(context.Background(), lookup)
	spec := prepared.Spec
	if err != nil || spec.Model != "m" {
		t.Fatalf("spec=%#v err=%v", spec, err)
	}
	_, err = client.RenderSystemSections(context.Background(), lookup, spec)
	if err == nil || calls.Load() != 2 {
		t.Fatalf("server failures must be returned without retry: calls=%d err=%v", calls.Load(), err)
	}
}

func TestPlatformToolSendsLoopName(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload struct {
			LoopName string `json:"loop_name"`
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil || payload.LoopName != "agent:one" {
			t.Errorf("platform tool loop name = %q, err = %v", payload.LoopName, err)
		}
		_, _ = w.Write([]byte(`{"result":{"output":"denied","is_error":true},"append_records":[]}`))
	}))
	defer server.Close()
	client, err := New(server.URL, make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	result, err := client.CallPlatformTool(context.Background(), Lookup{SessionID: "s1", UserID: "alice"},
		"agent:one", "workspace:CD", "call-1", map[string]any{"path": "/workspace/project"})
	if err != nil || !result.Result.IsError || result.Result.Output != "denied" {
		t.Fatalf("result = %#v, err = %v", result, err)
	}
}

func TestCapacityClassificationRequiresExactPreparationContract(t *testing.T) {
	for _, test := range []struct {
		path   string
		status int
		body   string
		want   bool
	}{
		{"/internal/runner/prepare", 503, `{"detail":{"code":"sandbox_capacity_unavailable"}}`, true},
		{"/internal/runner/prepare", 500, `{"detail":{"code":"sandbox_capacity_unavailable"}}`, false},
		{"/internal/runner/prepare", 503, `{"detail":"no_ready_node_capacity private"}`, false},
		{"/other", 503, `{"detail":{"code":"sandbox_capacity_unavailable"}}`, false},
	} {
		if got := IsSandboxCapacityError(&StatusError{Path: test.path, Code: test.status, Body: test.body}); got != test.want {
			t.Fatalf("classification=%v want=%v", got, test.want)
		}
	}
}
