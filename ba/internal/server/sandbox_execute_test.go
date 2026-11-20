package server

import (
	"context"
	"encoding/json"
	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/authtest"
)

func TestSandboxExecutionUsesAuthenticatedOwner(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]string{"user_id": strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")})
	}))
	defer upstream.Close()
	client, err := authtest.NewClient(upstream.URL, upstream.Client())
	if err != nil {
		t.Fatal(err)
	}
	calls := 0
	expectedScript := "exit 3"
	handler := auth.RequireAuthenticated(client, SandboxExecuteHandler(func(_ context.Context, user string) (string, error) { return "sandbox-" + user, nil }, func(_ context.Context, user, script, cwd string, timeout time.Duration) (execution.ScriptResult, error) {
		calls++
		if user != "sandbox-alice" || script != expectedScript || cwd != "/root/work" || timeout != 120*time.Second {
			t.Fatalf("wrong execution identity or command: %q %q %q %s", user, script, cwd, timeout)
		}
		code := 3
		return execution.ScriptResult{CommandResult: execution.CommandResult{ExitCode: &code, Output: "facts"}, Stdout: "stdout facts"}, nil
	}))
	bodies := []string{`{"script":"exit 3","cwd":"/root/work"}`, `{"script":"exit 3","cwd":"/root/work","user_id":"bob"}`}
	for _, script := range []string{strings.Repeat("中", 200000), strings.Repeat("\x01", 200000)} {
		body, err := json.Marshal(map[string]string{"script": script, "cwd": "/root/work"})
		if err != nil {
			t.Fatal(err)
		}
		bodies = append(bodies, string(body))
	}
	for _, body := range bodies {
		var input struct {
			Script string `json:"script"`
		}
		if err := json.Unmarshal([]byte(body), &input); err != nil {
			t.Fatal(err)
		}
		expectedScript = input.Script
		req := httptest.NewRequest("POST", "/api/sandbox/execute", strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer alice")
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, req)
		want := 200
		if strings.Contains(body, "user_id") {
			want = 400
		}
		if response.Code != want {
			t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
		}
		if want == 200 {
			var result struct {
				Output          string `json:"output"`
				Stdout          string `json:"stdout"`
				StdoutTruncated bool   `json:"stdout_truncated"`
			}
			if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil || result.Output != "facts" || result.Stdout != "stdout facts" || result.StdoutTruncated {
				t.Fatalf("script streams missing: body=%s error=%v", response.Body.String(), err)
			}
		}
	}
	if calls != 3 {
		t.Fatalf("executions=%d", calls)
	}
	response := httptest.NewRecorder()
	SandboxExecuteHandler(nil, nil).ServeHTTP(response, httptest.NewRequest("POST", "/api/sandbox/execute", nil))
	if response.Code != 401 {
		t.Fatal("anonymous execution was admitted")
	}
}
