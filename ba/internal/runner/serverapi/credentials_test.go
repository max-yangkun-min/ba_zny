package serverapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestRunCredentialReachesChildContextAndPlatformWithoutPersisting(t *testing.T) {
	token := "only-this-run-token"
	seen := map[string]int{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var input map[string]any
		if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
			t.Fatal(err)
		}
		if input["registry_token"] != token {
			t.Errorf("%s lost run credential", r.URL.Path)
		}
		seen[r.URL.Path]++
		if r.URL.Path == "/internal/runner/prepare" {
			// Even an accidental echoed query field cannot enter run_start.Raw.
			_ = json.NewEncoder(w).Encode(map[string]any{"spec": map[string]any{"session_id": "s1", "user_id": "alice", "registry_token": token, "runtime_env": map[string]string{"secret": "env-secret"}, "sandbox_spec": map[string]any{"environment": map[string]string{"PLUGIN_TOKEN": "sandbox-secret"}}}, "credential": map[string]any{"llm_api_key": "model-secret", "blade_api_token": token}, "env": map[string]string{"RUNTIME_SECRET": "env-secret"}})
		} else if strings.HasSuffix(r.URL.Path, "/platform-tool") {
			http.Error(w, "credential failed: "+token, http.StatusBadGateway)
		} else {
			_, _ = w.Write([]byte(`{}`))
		}
	}))
	defer server.Close()
	client, _ := New(server.URL, make([]byte, 32))
	ctx := WithRegistryToken(context.Background(), "s1", token)
	lookup := Lookup{SessionID: "s1", UserID: "alice"}
	prepared, err := client.PrepareRun(ctx, lookup)
	spec := prepared.Spec
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(spec.Raw), token) || strings.Contains(string(spec.Raw), "env-secret") || strings.Contains(string(spec.Raw), "sandbox-secret") || strings.Contains(string(spec.Raw), "model-secret") {
		t.Fatal("credential entered durable spec")
	}
	if prepared.Credential.LLMAPIKey != "model-secret" || prepared.Credential.BladeAPIToken != token || prepared.Env["RUNTIME_SECRET"] != "env-secret" {
		t.Fatal("prepare lost memory-only secrets")
	}
	if spec.SandboxSpec == nil || spec.SandboxSpec.Environment["PLUGIN_TOKEN"] != "sandbox-secret" {
		t.Fatal("cold execution lost its private configuration")
	}
	if _, err = client.GetChildSpec(ctx, lookup, "agent:one", "prompt", "skill"); err != nil {
		t.Fatal(err)
	}
	if _, err = client.PrepareRun(ctx, lookup); err != nil {
		t.Fatal(err)
	}
	if _, err = client.PrepareFlow(ctx, lookup, "org/flow", "main", nil); err != nil {
		t.Fatal(err)
	}
	_, err = client.CallPlatformTool(ctx, lookup, "agent:one", "skill:ReadSkill", "call", nil)
	if err == nil || strings.Contains(err.Error(), token) {
		t.Fatalf("unredacted service error: %v", err)
	}
	before := len(seen)
	if _, err = client.PrepareRun(ctx, Lookup{SessionID: "another", UserID: "alice"}); err == nil {
		t.Fatal("cross-session token forwarding accepted")
	}
	if len(seen) != before {
		t.Fatal("cross-session request reached server")
	}
}

func TestServiceCredentialsNeverFollowRedirects(t *testing.T) {
	reached := false
	destination := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { reached = true }))
	defer destination.Close()
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, destination.URL, http.StatusTemporaryRedirect)
	}))
	defer origin.Close()
	client, _ := New(origin.URL, make([]byte, 32))
	ctx := WithRegistryToken(context.Background(), "s1", "run-token")
	if _, err := client.PrepareRun(ctx, Lookup{SessionID: "s1", UserID: "alice"}); err == nil {
		t.Fatal("redirect accepted")
	}
	if reached {
		t.Fatal("service credential followed redirect")
	}
	transport := client.http.Transport.(*http.Transport)
	if transport.Proxy != nil {
		t.Fatal("service client uses environment proxy")
	}
}
