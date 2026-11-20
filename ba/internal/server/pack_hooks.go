package server

import (
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/packevents"
)

const packHookPath = "/api/hooks/packs/{name}/events"
const packHookKeyPath = "/api/packs/{name}/hook-key"
const maxPackEventBody = 300 << 10

type packEventInput struct {
	Type    string          `json:"type"`
	Payload json.RawMessage `json:"payload"`
	Key     string          `json:"dedupe_key"`
}

// Unknown identity fields are ignored: ownership comes exclusively from the
// authenticated account or key. Both entry points use the same body limits.
func readPackEvent(w http.ResponseWriter, r *http.Request) (packEventInput, error) {
	var in packEventInput
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxPackEventBody))
	err := dec.Decode(&in)
	if err == nil && dec.Decode(new(any)) != io.EOF {
		err = errors.New("来函格式无效")
	}
	return in, err
}

// serveHook is explicitly public in the Go route table; it never uses a login
// cookie or bearer identity. The key's owner is the sole authority.
func (s *packEventService) serveHook(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	name, key := r.PathValue("name"), r.Header.Get("X-Blade-Key")
	if err := s.store.CheckHookKey(r.Context(), name, key); err != nil {
		s.hookError(w, err)
		return
	}
	in, err := readPackEvent(w, r)
	if err != nil {
		writeSearchProblem(w, 400, "来函格式无效或内容过大")
		return
	}
	event, err := s.store.AdmitHook(r.Context(), name, key, in.Key, in.Type, in.Payload)
	if err != nil {
		s.hookError(w, err)
		return
	}
	writeSearchJSON(w, http.StatusAccepted, event)
}
func (s *packEventService) hookError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, packevents.ErrHookUnauthorized):
		writeSearchProblem(w, 401, "接入密钥无效或风格未启用")
	case errors.Is(err, packevents.ErrHookRateLimited):
		w.Header().Set("Retry-After", "60")
		writeSearchProblem(w, 429, err.Error())
	default:
		writeSearchProblem(w, 400, "来函暂时无法接收")
	}
}

func (s *packEventService) hookKeyHandler(w http.ResponseWriter, r *http.Request) {
	auth.RequireAuthenticated(s.auth, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		user, _ := auth.UserIDFromContext(r.Context())
		name := r.PathValue("name")
		configured, err := s.store.HasHookKey(r.Context(), user, name)
		if err != nil {
			writeSearchProblem(w, 404, "风格未启用")
			return
		}
		result := map[string]any{"configured": configured, "url": packHookURL(r, name)}
		if r.Method == http.MethodPost {
			key, err := s.store.RotateHookKey(r.Context(), user, name)
			if err != nil {
				writeSearchProblem(w, 400, "接入密钥暂时无法生成")
				return
			}
			result["key"], result["configured"] = key, true
		}
		writeSearchJSON(w, 200, result)
	})).ServeHTTP(w, r)
}

func packHookURL(r *http.Request, name string) string {
	origin := strings.TrimRight(strings.TrimSpace(os.Getenv("BLADE_PUBLIC_API_URL")), "/")
	if origin == "" {
		origin = externalURL(r, "")
	}
	u, err := url.Parse(origin)
	if err != nil || u.User != nil || u.RawQuery != "" || u.Fragment != "" || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" {
		return ""
	}
	host := strings.ToLower(u.Hostname())
	ip := net.ParseIP(host)
	if host == "localhost" || strings.HasSuffix(host, ".localhost") || host == "host.docker.internal" || host == "0.0.0.0" || (ip != nil && (ip.IsLoopback() || ip.IsUnspecified())) {
		return ""
	}
	return strings.TrimRight(u.String(), "/") + "/api/hooks/packs/" + url.PathEscape(name) + "/events"
}
