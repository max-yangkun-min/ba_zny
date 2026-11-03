package server

import "testing"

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
