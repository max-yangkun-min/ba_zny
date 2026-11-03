package server

import (
	"os"
	"testing"
)

func TestRewritePluginFileOrigin(t *testing.T) {
	tests := []struct {
		name   string
		origin string
		want   string
	}{
		{"ipv4", "http://127.0.0.1:8020", "http://host.docker.internal:8020"},
		{"localhost", "https://localhost:8443", "https://host.docker.internal:8443"},
		{"ipv6", "http://[::1]:8020", "http://host.docker.internal:8020"},
		{"unspecified", "http://0.0.0.0:8020", "http://host.docker.internal:8020"},
		{"no port", "https://localhost", "https://host.docker.internal"},
		{"ipv6 no port", "http://[::1]", "http://host.docker.internal"},
		{"case insensitive", "http://LOCALHOST:8020", "http://host.docker.internal:8020"},
		{"url components", "https://user:pass@localhost:8020/base?q=a#fragment", "https://user:pass@host.docker.internal:8020/base?q=a#fragment"},
		{"public host", "https://agent.example.com:8020/base", "https://agent.example.com:8020/base"},
		{"private host", "http://192.168.130.226:8020", "http://192.168.130.226:8020"},
		{"gateway", "http://host.docker.internal:8020", "http://host.docker.internal:8020"},
		{"similar host", "http://localhost.example.com:8020", "http://localhost.example.com:8020"},
		{"empty", "", ""},
		{"invalid url", "http://[::1", "http://[::1"},
		{"invalid port", "http://localhost:bad", "http://localhost:bad"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := rewritePluginFileOrigin(tt.origin); got != tt.want {
				t.Errorf("rewritePluginFileOrigin(%q) = %q, want %q", tt.origin, got, tt.want)
			}
		})
	}
}

func TestPluginFileOriginPrefersPublicAgentURL(t *testing.T) {
	endpoints := t.TempDir() + "/endpoints.json"
	if err := os.WriteFile(endpoints, []byte(`{"services":{"agent":"https://agent.example.com/"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("BLADE_SERVICE_AGENT_URL", "http://127.0.0.1:8020")
	t.Setenv("BLADE_PUBLIC_API_URL", "https://public.example.com/")
	if got := pluginFileOrigin(endpoints); got != "https://public.example.com" {
		t.Fatalf("public override: got %q", got)
	}
	t.Setenv("BLADE_PUBLIC_API_URL", "")
	if got := pluginFileOrigin(endpoints); got != "https://agent.example.com" {
		t.Fatalf("endpoints agent: got %q", got)
	}
	if got := pluginFileOrigin(t.TempDir() + "/missing.json"); got != "http://host.docker.internal:8020" {
		t.Fatalf("local fallback: got %q", got)
	}
	t.Setenv("BLADE_SERVICE_AGENT_URL", "")
	t.Setenv("BLADE_AGENT_PORT", "9000")
	if got := pluginFileOrigin(t.TempDir() + "/missing.json"); got != "http://host.docker.internal:9000" {
		t.Fatalf("port fallback: got %q", got)
	}
}
