package server

import (
	"net"
	"net/url"
	"strings"
)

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
