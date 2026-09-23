package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
)

// The user's effective configuration lives in blade-oauth, not in this
// deployment's database. This route is a proxy: it forwards the caller's own
// credential to blade-oauth and returns one key of the answer.
//
// Mirrors server/src/blade_agent/server/routes/user_config.py, including its
// status codes and detail strings — the built Web reads the "logos" key through
// it on every page load, so a changed shape is a visibly broken brand header.
const (
	userConfigPath     = "/api/users/me/config/{key}"
	userConfigUpstream = "/api/v1/config/me"
	// Python uses one httpx.Timeout(5.0) for the whole call.
	userConfigTimeout = 5 * time.Second
	// The upstream answer is a small configuration object. The bound only has to
	// be far above any legitimate response; Python is bounded by httpx defaults.
	userConfigMaxBody = 1 << 20
)

type UserConfigHandler struct {
	auth     *auth.Client
	endpoint string
	http     *http.Client
}

// NewUserConfigHandler takes the OAuth internal endpoint as loaded for this
// deployment. An empty endpoint means the local authentication chain is not
// assembled, and every request answers 502 rather than calling an unknown host.
func NewUserConfigHandler(client *auth.Client, endpoint string) *UserConfigHandler {
	return &UserConfigHandler{
		auth:     client,
		endpoint: strings.TrimRight(strings.TrimSpace(endpoint), "/"),
		// One client, not one per request: Python builds an httpx.AsyncClient per
		// call, which is the one detail not copied — it changes connection reuse,
		// never a response.
		http: &http.Client{},
	}
}

func (h *UserConfigHandler) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth.ApplyCORS(w, r)
		if r.Method != http.MethodGet {
			methodNotAllowed(w, r.Method)
			return
		}
		// This handler resolves identity itself because it needs the credential,
		// which RequireAuthenticated deliberately does not expose.
		_, credential, err := h.auth.UserIDWithCredential(r.Context(), r)
		if err != nil {
			auth.WriteAuthFailure(w, err)
			return
		}
		if credential.Token == "" || h.endpoint == "" {
			// Authenticated, but this process cannot act on the caller's behalf:
			// identity came from the Python bridge. Never call upstream without a
			// credential, and never answer with an empty configuration.
			writeJSONError(w, http.StatusBadGateway, "User configuration token unavailable")
			return
		}
		config, failure := h.loadConfig(r.Context(), credential.Token)
		if failure != nil {
			if errors.Is(failure.cause, context.Canceled) && r.Context().Err() != nil {
				// The caller went away; there is nobody left to answer.
				return
			}
			writeJSONError(w, failure.status, failure.detail)
			return
		}
		key := r.PathValue("key")
		value, ok := config[key]
		if !ok {
			// The built Web probes optional co-branding on every page. An absent
			// value is expected there; retain 404 for ordinary key reads.
			if key == "logos" && r.URL.Query().Get("optional") == "true" {
				writeUserJSON(w, http.StatusOK, userConfigValue{Key: key, Value: json.RawMessage("null")})
				return
			}
			writeJSONError(w, http.StatusNotFound, "User configuration key not found")
			return
		}
		// A stored JSON null and a missing key are different answers, so the raw
		// value is passed through instead of being decoded and re-encoded.
		writeUserJSON(w, http.StatusOK, userConfigValue{Key: key, Value: value})
	})
}

type userConfigValue struct {
	Key   string          `json:"key"`
	Value json.RawMessage `json:"value"`
}

type upstreamFailure struct {
	status int
	detail string
	cause  error
}

// loadConfig maps every upstream outcome onto the status Python produces. The
// distinction that matters is the timeout: it stays a 504, while a transport
// failure is a 502, so a slow blade-oauth is not reported as a broken one.
func (h *UserConfigHandler) loadConfig(
	ctx context.Context, token string,
) (map[string]json.RawMessage, *upstreamFailure) {
	ctx, cancel := context.WithTimeout(ctx, userConfigTimeout)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, h.endpoint+userConfigUpstream, nil)
	if err != nil {
		return nil, &upstreamFailure{http.StatusBadGateway, "Failed to request user configuration", err}
	}
	request.Header.Set("Authorization", "Bearer "+token)
	response, err := h.http.Do(request)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return nil, &upstreamFailure{http.StatusGatewayTimeout, "User configuration request timed out", err}
		}
		return nil, &upstreamFailure{http.StatusBadGateway, "Failed to request user configuration", err}
	}
	defer response.Body.Close()
	if response.StatusCode >= 400 {
		return nil, &upstreamFailure{http.StatusBadGateway, "User configuration service rejected the request", nil}
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, userConfigMaxBody+1))
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return nil, &upstreamFailure{http.StatusGatewayTimeout, "User configuration request timed out", err}
		}
		return nil, &upstreamFailure{http.StatusBadGateway, "Failed to request user configuration", err}
	}
	var config map[string]json.RawMessage
	// A JSON array, string or oversized body all land here: Python requires the
	// payload to be a dict and reports anything else as an invalid response.
	if len(body) > userConfigMaxBody || json.Unmarshal(body, &config) != nil || config == nil {
		return nil, &upstreamFailure{http.StatusBadGateway, "Invalid user configuration response", nil}
	}
	return config, nil
}
