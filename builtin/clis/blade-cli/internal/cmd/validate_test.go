package cmd

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestSkillValidateCallsSessionServerWithDefaultPath(t *testing.T) {
	var method, path, artifactPath string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		method = r.Method
		path = r.URL.Path
		var request authoringValidateRequest
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Errorf("decode request: %v", err)
		}
		artifactPath = request.Path
		writeJSON(t, w, authoringValidateResp{
			Valid:        true,
			ArtifactType: "skill",
			Name:         "invoice-check",
			Path:         request.Path,
		})
	}))
	t.Cleanup(server.Close)
	t.Setenv(envSessionID, "session-1")

	output, err := runRootForTest(t, server.URL, "skill", "validate")
	if err != nil {
		t.Fatalf("validate skill: %v", err)
	}
	if method != http.MethodPost || path != "/api/sessions/session-1/skill-validate" {
		t.Fatalf("request = %s %s", method, path)
	}
	if artifactPath != "skill_data" {
		t.Fatalf("artifact path = %q", artifactPath)
	}
	if !strings.Contains(output, "校验通过：Skill invoice-check（skill_data）") {
		t.Fatalf("unexpected output: %s", output)
	}
}

func TestSolutionValidatePassesExplicitWorkspacePath(t *testing.T) {
	var artifactPath string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request authoringValidateRequest
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Errorf("decode request: %v", err)
		}
		artifactPath = request.Path
		writeJSON(t, w, authoringValidateResp{
			Valid:        true,
			ArtifactType: "solution",
			Name:         "invoice-workbench",
			Path:         request.Path,
		})
	}))
	t.Cleanup(server.Close)
	t.Setenv(envSessionID, "session-1")

	_, err := runRootForTest(t, server.URL, "solution", "validate", "solutions/invoice")
	if err != nil {
		t.Fatalf("validate solution: %v", err)
	}
	if artifactPath != "solutions/invoice" {
		t.Fatalf("artifact path = %q", artifactPath)
	}
}

func TestAuthoringValidateRequiresSession(t *testing.T) {
	t.Setenv(envSessionID, "")

	_, err := runRootForTest(t, "http://127.0.0.1:1", "skill", "validate")
	if err == nil {
		t.Fatal("expected missing session error")
	}
	if ExitCodeFor(err) != 2 {
		t.Fatalf("exit code = %d, want 2", ExitCodeFor(err))
	}
}
