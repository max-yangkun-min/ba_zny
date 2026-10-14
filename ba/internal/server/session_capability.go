package server

import (
	"errors"
	"fmt"
	"net/url"
	"strings"
)

func sessionIDForRouting(path string) (string, bool) {
	parts := splitPath(path)
	if len(parts) >= 3 && parts[0] == "api" && parts[1] == "sessions" {
		id := parts[2]
		return id, validSessionID(id) != ""
	}
	if len(parts) >= 4 && parts[0] == "api" && parts[1] == "browser-extension" && parts[2] == "sessions" {
		id := parts[3]
		return id, validSessionID(id) != ""
	}
	return "", false
}

func normalizeSessionServiceURL(value string) (string, error) {
	raw := strings.TrimSpace(strings.TrimRight(value, "/"))
	if raw == "" {
		return "", errors.New("service URL is empty")
	}
	if !strings.Contains(raw, "://") {
		raw = "http://" + raw
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return "", fmt.Errorf("invalid service URL %q", value)
	}
	return raw, nil
}
