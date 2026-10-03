package llm

import (
	"context"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"
)

func TestProviderHeadersUseRuntimeIdentityOnEveryAttempt(t *testing.T) {
	identity := CallIdentity{SessionID: "s1", UserID: "alice", RunID: "run-1", LoopName: "agent:one", ParentLoopName: "root", Source: "sdk", CallRole: "main"}
	ctx := WithCallIdentity(context.Background(), identity)
	static := map[string]string{"X-SESSION-id": "old", "x-CLIENT-REQUEST-id": "old", "X-Eval-Agent-ID": "old", "x-eval-agent-id": "also-old", "X-Trace-Source": "internal", "x-custom": "preserved"}
	before := map[string]string{}
	for key, value := range static {
		before[key] = value
	}
	var ids []string
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id := r.Header.Get("x-client-request-id")
		bytes, err := hex.DecodeString(id)
		if err != nil || len(bytes) != 16 {
			t.Errorf("request id=%q", id)
		}
		ids = append(ids, id)
		for key, want := range map[string]string{"X-Session-ID": "s1", "Session_id": "s1", "X-Session-Affinity": "s1", "X-Eval-Session-ID": "s1", "X-Eval-Agent-ID": "agent:one", "X-Eval-Parent-Agent-ID": "main", "X-Eval-Agent-Kind": "fork", "X-Eval-Agent-Name": "blade_agent", "X-Eval-Call-Role": "main", "X-User-ID": "alice", "X-Custom": "preserved"} {
			if r.Header.Get(key) != want || len(r.Header.Values(key)) != 1 {
				t.Errorf("%s=%v want=%s", key, r.Header.Values(key), want)
			}
		}
		if r.Header.Get("X-Trace-Source") != "" {
			t.Error("internal trace source leaked")
		}
		if len(ids) == 1 {
			http.Error(w, "transient", 503)
			return
		}
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n")
	}))
	defer endpoint.Close()
	if _, err := New().Complete(ctx, Request{URL: endpoint.URL, Model: "m", Headers: static}, nil); err != nil {
		t.Fatal(err)
	}
	if len(ids) != 2 || ids[0] == ids[1] {
		t.Fatalf("attempt ids=%v", ids)
	}
	if !reflect.DeepEqual(static, before) || CallIdentityFromContext(ctx) != identity {
		t.Fatal("configuration or caller identity mutated")
	}
	root := identity
	root.LoopName, root.ParentLoopName = "root", ""
	headers := providerHeaders(WithCallIdentity(ctx, root), map[string]string{"X-Eval-Parent-Agent-ID": "stale-child"})
	if headers["x-eval-parent-agent-id"] != "" || headers["x-eval-agent-id"] != "main" || headers["x-eval-agent-kind"] != "main" {
		t.Fatalf("root headers=%v", headers)
	}
}

func TestProviderAffinityPreservesExistingSessionFallback(t *testing.T) {
	for _, key := range []string{"X-Session-ID", "x-TRACE-session-id"} {
		headers := providerHeaders(context.Background(), map[string]string{key: "  existing  ", "Authorization": "Bearer configured"})
		if headers["x-session-id"] != "existing" || headers["session_id"] != "existing" || headers["x-session-affinity"] != "existing" || headers["Authorization"] != "Bearer configured" {
			t.Fatalf("headers=%v", headers)
		}
		if headers["x-eval-agent-id"] != "" {
			t.Fatal("invented run attribution")
		}
	}
}
