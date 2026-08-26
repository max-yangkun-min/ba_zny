package cmd

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/so2liu/blade-agent/cli/internal/client"
)

func TestValidateAgentRunInputsRequiresRunID(t *testing.T) {
	err := validateAgentRunInputs("", "hi")
	if err == nil {
		t.Fatal("expected error for missing BLADE_WORKFLOW_RUN_ID")
	}
}

func TestValidateAgentRunInputsRequiresPrompt(t *testing.T) {
	err := validateAgentRunInputs("run-1", "")
	if err == nil {
		t.Fatal("expected error for empty prompt")
	}
}

func TestValidateAgentRunInputsAcceptsValidInputs(t *testing.T) {
	if err := validateAgentRunInputs("run-1", "hi"); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
}

func TestAgentRunPostsToSessionScopedPathWithRunIDHeader(t *testing.T) {
	var gotPath, gotRunID string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotRunID = r.Header.Get("X-Blade-Workflow-Run-Id")
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		if body["prompt"] != "do the thing" {
			t.Fatalf("prompt = %v", body["prompt"])
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(agentRunResp{Output: "fork output"})
	}))
	defer server.Close()

	cli, err := client.NewWith(server.URL, "tok")
	if err != nil {
		t.Fatal(err)
	}
	var out agentRunResp
	err = cli.PostWithTimeoutHeaders(
		"/api/sessions/"+pathEscape("s1")+"/agents:run",
		map[string]any{"prompt": "do the thing", "description": "", "max_turns": 60},
		&out,
		5*time.Second,
		map[string]string{"X-Blade-Workflow-Run-Id": "run-42"},
	)
	if err != nil {
		t.Fatal(err)
	}
	if gotPath != "/api/sessions/s1/agents:run" {
		t.Fatalf("path = %q", gotPath)
	}
	if gotRunID != "run-42" {
		t.Fatalf("run id header = %q", gotRunID)
	}
	if out.Output != "fork output" {
		t.Fatalf("output = %q", out.Output)
	}
}
