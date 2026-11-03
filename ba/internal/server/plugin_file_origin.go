package server

import (
	"encoding/json"
	"net"
	"net/url"
	"os"
	"strings"
)

// pluginFileOrigin is the address plugins use to download and upload granted
// files. Store plugins run in the user's sandbox, which BSS may place on
// another machine, so prefer the public Agent address like Blade CLI does
// (server/deps.py compose_blade_cli_env). Loopback only works on one machine.
func pluginFileOrigin(endpointsPath string) string {
	origin := strings.TrimSpace(os.Getenv("BLADE_PUBLIC_API_URL"))
	if origin == "" {
		if data, err := os.ReadFile(endpointsPath); err == nil {
			var document struct {
				Services map[string]string `json:"services"`
			}
			if json.Unmarshal(data, &document) == nil {
				origin = strings.TrimSpace(document.Services["agent"])
			}
		}
	}
	if origin == "" {
		origin = strings.TrimSpace(os.Getenv("BLADE_SERVICE_AGENT_URL"))
	}
	if origin == "" {
		port := strings.TrimSpace(os.Getenv("BLADE_AGENT_PORT"))
		if port == "" {
			port = "8020"
		}
		origin = "http://host.docker.internal:" + port
	}
	return rewritePluginFileOrigin(strings.TrimRight(origin, "/"))
}

// Sandbox plugins must reach the host rather than their own loopback interface.
func rewritePluginFileOrigin(origin string) string {
	parsed, err := url.Parse(origin)
	if err != nil {
		return origin
	}
	switch strings.ToLower(parsed.Hostname()) {
	case "127.0.0.1", "localhost", "::1", "0.0.0.0":
		port := parsed.Port()
		parsed.Host = "host.docker.internal"
		if port != "" {
			parsed.Host = net.JoinHostPort(parsed.Host, port)
		}
		return parsed.String()
	default:
		return origin
	}
}
