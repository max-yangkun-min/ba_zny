package platformtools

import (
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
)

// APIRequest is constructed by the Go tools, never exposed as a model schema.
// The gateway admits only the fixed platform paths below.
type APIRequest struct {
	SessionID string          `json:"session_id"`
	UserID    string          `json:"user_id"`
	Token     string          `json:"token"`
	Method    string          `json:"method"`
	Path      string          `json:"path"`
	Query     url.Values      `json:"query,omitempty"`
	Body      json.RawMessage `json:"body,omitempty"`
}
type APIResponse struct {
	Status int             `json:"status"`
	Body   json.RawMessage `json:"body"`
}

var apiPaths = map[string][]string{
	"PUT":    {"/api/me/miniapps/{name}/hidden"},
	"GET":    {"/api/media/models", "/api/media/images/{id}", "/api/media/videos/{id}", "/api/profile", "/api/scheduled-tasks", "/api/scheduled-tasks/{id}", "/api/scheduled-tasks/{id}/runs", "/api/memories", "/api/memories/{id}", "/api/sessions", "/api/sessions/{id}/history", "/api/sessions/{id}/ls", "/api/agent-board/sessions/{id}/task-container", "/api/agent-board/projects/{id}", "/api/agent-board/projects/{id}/members", "/api/agent-board/projects/{id}/board-tasks", "/api/agent-board/projects/{id}/board-tasks/{task}", "/api/room-agent/messages", "/api/room-agent/files", "/api/topic-agent/files", "/api/sessions/{id}/ports", "/api/sessions/{id}/background-tasks", "/api/sessions/{id}/background-tasks/{task}"},
	"POST":   {"/api/media/images", "/api/media/videos", "/api/packs/layout", "/api/styles/reset", "/api/scheduled-tasks", "/api/scheduled-tasks/{id}/stop", "/api/scheduled-tasks/{id}/start", "/api/scheduled-tasks/{id}/renew", "/api/memories", "/api/agent-board/projects/{id}/board-tasks", "/api/agent-board/projects/{id}/board-tasks/{task}/stop", "/api/agent-board/projects/from-session", "/api/room-agent/say", "/api/room-agent/stage", "/api/sessions/{id}/ports/acquire", "/api/sessions/{id}/background-tasks/{task}/stop", "/api/sessions/{id}/preview-url"},
	"PATCH":  {"/api/scheduled-tasks/{id}", "/api/agent-board/projects/{id}/board-tasks/{task}"},
	"DELETE": {"/api/scheduled-tasks/{id}", "/api/sessions/{id}/ports/{port}"},
}

func AllowedAPI(method, path string) bool {
	if !strings.HasPrefix(path, "/api/") || strings.ContainsAny(path, "%?#\\") {
		return false
	}
	parts := strings.Split(path, "/")
	for _, p := range parts {
		if p == "." || p == ".." {
			return false
		}
	}
	if len(parts) == 6 && parts[1] == "api" && parts[2] == "packs" && parts[3] != "" && parts[4] == "records" && parts[5] != "" && (method == "GET" || method == "POST") {
		return true
	}
	if len(parts) == 7 && parts[1] == "api" && parts[2] == "packs" && parts[3] != "" && parts[4] == "records" && parts[5] != "" && parts[6] != "" && method == "DELETE" {
		return true
	}
	if method == "GET" && len(parts) >= 6 && parts[1] == "api" && parts[2] == "sessions" && parts[3] != "" && parts[4] == "ls" {
		return true
	}
	for _, pattern := range apiPaths[method] {
		wanted := strings.Split(pattern, "/")
		if len(parts) != len(wanted) {
			continue
		}
		ok := true
		for i, p := range wanted {
			if strings.HasPrefix(p, "{") {
				if parts[i] == "" {
					ok = false
				}
			} else if parts[i] != p {
				ok = false
			}
		}
		if ok {
			return true
		}
	}
	return false
}
func NewRequest(method, path string, query url.Values, body any) APIRequest {
	raw, _ := json.Marshal(body)
	if body == nil {
		raw = nil
	}
	return APIRequest{Method: method, Path: path, Query: query, Body: raw}
}
func (r APIRequest) HTTPRequest() (*http.Request, error) {
	target := r.Path
	if len(r.Query) > 0 {
		target += "?" + r.Query.Encode()
	}
	return http.NewRequest(r.Method, target, strings.NewReader(string(r.Body)))
}
