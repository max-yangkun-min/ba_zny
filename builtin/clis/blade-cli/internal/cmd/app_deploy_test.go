package cmd

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestParseEnvFlagsSplitsOnFirstEquals(t *testing.T) {
	env, err := parseEnvFlags([]string{"FOO=bar", "BASE_URL=http://x?y=1"})
	if err != nil {
		t.Fatal(err)
	}
	if env["FOO"] != "bar" || env["BASE_URL"] != "http://x?y=1" {
		t.Fatalf("env = %#v", env)
	}
}

func TestParseEnvFlagsRejectsMissingEquals(t *testing.T) {
	if _, err := parseEnvFlags([]string{"NOEQUALS"}); err == nil {
		t.Fatal("expected error for missing '='")
	}
}

func TestParseEnvFlagsEmptyWhenNoPairs(t *testing.T) {
	env, err := parseEnvFlags(nil)
	if err != nil {
		t.Fatal(err)
	}
	if env != nil {
		t.Fatalf("env = %#v, want nil", env)
	}
}

func TestAppDeployUpSendsComposeParamsWhenBothPortsGiven(t *testing.T) {
	var captured appDeployUpRequest
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := json.NewDecoder(r.Body).Decode(&captured); err != nil {
			t.Fatal(err)
		}
		writeJSON(t, w, map[string]any{"status": "creating"})
	}))
	defer server.Close()

	t.Setenv(envSessionID, "session-1")
	_, err := runRootForTest(t, server.URL, "app", "deploy", "up",
		"--container-port", "8080",
		"--host-port", "25577",
		"--env", "FOO=bar",
		"--persist-path", "/app/data",
	)
	if err != nil {
		t.Fatal(err)
	}
	if captured.Compose == nil {
		t.Fatal("compose params not sent")
	}
	if captured.Compose.ContainerPort != 8080 || captured.Compose.HostPort != 25577 {
		t.Fatalf("compose = %#v", captured.Compose)
	}
	if captured.Compose.Environment["FOO"] != "bar" {
		t.Fatalf("environment = %#v", captured.Compose.Environment)
	}
	if captured.Compose.PersistContainerPath != "/app/data" {
		t.Fatalf("persist path = %q", captured.Compose.PersistContainerPath)
	}
	if captured.Compose.BuildContext != ".." || captured.Compose.Dockerfile != "deploy/Dockerfile" ||
		captured.Compose.HealthCheckPath != "/" {
		t.Fatalf("defaults not applied: %#v", captured.Compose)
	}
}

func TestAppDeployUpRejectsMissingPortFlags(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Fatal("server 不该被调用——校验该在客户端就失败")
	}))
	defer server.Close()

	t.Setenv(envSessionID, "session-1")
	if _, err := runRootForTest(t, server.URL, "app", "deploy", "up"); err == nil {
		t.Fatal("expected error when --container-port/--host-port are omitted")
	}
}

func TestAppDeployUpRejectsOnlyOnePortFlag(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Fatal("server 不该被调用——校验该在客户端就失败")
	}))
	defer server.Close()

	t.Setenv(envSessionID, "session-1")
	if _, err := runRootForTest(t, server.URL, "app", "deploy", "up", "--container-port", "8080"); err == nil {
		t.Fatal("expected error when only --container-port is given")
	}
}

func TestAppDeployUpRejectsFlagsWithoutPortPair(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Fatal("server 不该被调用——校验该在客户端就失败")
	}))
	defer server.Close()

	t.Setenv(envSessionID, "session-1")
	if _, err := runRootForTest(t, server.URL, "app", "deploy", "up", "--env", "FOO=bar"); err == nil {
		t.Fatal("expected error when --env is given without the port pair")
	}
}

func TestAppDeployUpRejectsExplicitEmptyDockerfile(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Fatal("server 不该被调用——校验该在客户端就失败")
	}))
	defer server.Close()

	t.Setenv(envSessionID, "session-1")
	if _, err := runRootForTest(t, server.URL, "app", "deploy", "up",
		"--container-port", "8080",
		"--host-port", "25577",
		"--dockerfile", "",
	); err == nil {
		t.Fatal("expected error when --dockerfile is explicitly empty")
	}
}

func TestAppDeployUpPreservesExplicitEmptyBuildContext(t *testing.T) {
	var rawBody map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := json.NewDecoder(r.Body).Decode(&rawBody); err != nil {
			t.Fatal(err)
		}
		writeJSON(t, w, map[string]any{"status": "creating"})
	}))
	defer server.Close()

	t.Setenv(envSessionID, "session-1")
	_, err := runRootForTest(t, server.URL, "app", "deploy", "up",
		"--container-port", "8080",
		"--host-port", "25577",
		"--build-context", "",
		"--dockerfile", "Dockerfile",
	)
	if err != nil {
		t.Fatal(err)
	}
	compose, ok := rawBody["compose"].(map[string]any)
	if !ok {
		t.Fatal("compose params not sent")
	}
	value, present := compose["build_context"]
	if !present {
		t.Fatal("build_context key omitted from request body, want it present as empty string")
	}
	if value != "" {
		t.Fatalf("build_context = %v, want empty string", value)
	}
}

func TestAppDeployDomainHintFollowsExternalURL(t *testing.T) {
	withURL := renderRawJSON(map[string]any{"external_url": "https://app.example.com"})
	if !strings.Contains(withURL, "HTTP 请求带真实域名 Host") ||
		!strings.Contains(withURL, "WebSocket 握手的 Host 是网关目标地址") ||
		!strings.Contains(withURL, "浏览器域名保留在 Origin") ||
		!strings.Contains(withURL, "verify 不经过域名入口") {
		t.Fatalf("domain output = %s", withURL)
	}
	withoutURL := renderRawJSON(map[string]any{"external_url": ""})
	if withoutURL != "{\n  \"external_url\": \"\"\n}\n" {
		t.Fatalf("non-domain output = %s", withoutURL)
	}
}
