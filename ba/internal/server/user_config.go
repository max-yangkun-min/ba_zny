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
	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
)

const (
	userConfigPath           = "/api/users/me/config/{key}"
	effectiveConfigPath      = "/api/config/effective"
	effectiveConfigAssetPath = "/api/config/effective/assets/{key}"
	userConfigUpstream       = "/api/v1/config/me"
	// Python uses one httpx.Timeout(5.0) for the whole call.
	userConfigTimeout = 5 * time.Second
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
		http:     &http.Client{},
	}
}

func (h *UserConfigHandler) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth.ApplyCORS(w, r)
		if r.Method != http.MethodGet {
			methodNotAllowed(w, r.Method)
			return
		}
		_, credential, err := h.auth.UserIDWithCredential(r.Context(), r)
		if err != nil {
			auth.WriteAuthFailure(w, err)
			return
		}
		if credential.Token == "" || h.endpoint == "" {
			writeJSONError(w, http.StatusBadGateway, "User configuration token unavailable")
			return
		}
		config, failure := h.loadConfig(r.Context(), credential.Token)
		if failure != nil {
			if errors.Is(failure.cause, context.Canceled) && r.Context().Err() != nil {
				return
			}
			writeJSONError(w, failure.status, failure.detail)
			return
		}
		key := r.PathValue("key")
		value, ok := config[key]
		if !ok {
			if key == "logos" && r.URL.Query().Get("optional") == "true" {
				writeUserJSON(w, http.StatusOK, userConfigValue{Key: key, Value: json.RawMessage("null")})
				return
			}
			writeJSONError(w, http.StatusNotFound, "User configuration key not found")
			return
		}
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

func (h *UserConfigHandler) loadConfig(
	ctx context.Context, token string,
) (map[string]json.RawMessage, *upstreamFailure) {
	ctx, cancel := context.WithTimeout(ctx, userConfigTimeout)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, h.endpoint+userConfigUpstream+"?service=agent", nil)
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
	var manifest struct {
		Values map[string]json.RawMessage `json:"values"`
	}
	if len(body) > userConfigMaxBody || json.Unmarshal(body, &manifest) != nil || manifest.Values == nil {
		return nil, &upstreamFailure{http.StatusBadGateway, "Invalid user configuration response", nil}
	}
	config := manifest.Values

	return config, nil
}

func (h *UserConfigHandler) manifest(r *http.Request) (bladeauth.PublicConfig, error) {
	_, credential, err := h.auth.UserIDWithCredential(r.Context(), r)
	if err != nil {
		return bladeauth.PublicConfig{}, err
	}
	if credential.Token == "" || h.endpoint == "" {
		return bladeauth.PublicConfig{}, errors.New("configuration credential unavailable")
	}
	ctx, cancel := context.WithTimeout(r.Context(), userConfigTimeout)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, h.endpoint+userConfigUpstream+"?service=agent", nil)
	if err != nil {
		return bladeauth.PublicConfig{}, err
	}
	request.Header.Set("Authorization", "Bearer "+credential.Token)
	response, err := h.http.Do(request)
	if err != nil {
		return bladeauth.PublicConfig{}, err
	}
	defer response.Body.Close()
	if response.StatusCode != 200 {
		return bladeauth.PublicConfig{}, errors.New("effective configuration rejected")
	}
	var result bladeauth.PublicConfig
	if err := json.NewDecoder(io.LimitReader(response.Body, userConfigMaxBody)).Decode(&result); err != nil || result.Values == nil {
		return bladeauth.PublicConfig{}, errors.New("invalid effective configuration")
	}
	return result, nil
}
func projectEffectiveConfig(config bladeauth.PublicConfig) publicConfigView {
	result := projectPublicConfig(config)
	for key, ref := range config.Assets {
		if publicConfigAssetID(ref) != "" {
			result.Assets[key] = publicAssetView{URL: strings.Replace(result.Assets[key].URL, "/api/config/public/assets/", "/api/config/effective/assets/", 1)}
		}
	}
	return result
}
func (h *UserConfigHandler) ManifestHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, _, err := h.auth.UserIDWithCredential(r.Context(), r); err != nil {
			auth.WriteAuthFailure(w, err)
			return
		}
		w.Header().Set("Cache-Control", "private, no-store")
		w.Header().Set("Vary", "Authorization, Cookie")
		config, err := h.manifest(r)
		if err != nil {
			writeJSONError(w, http.StatusBadGateway, "Effective configuration is unavailable")
			return
		}
		writeUserJSON(w, http.StatusOK, projectEffectiveConfig(config))
	})
}
func (h *UserConfigHandler) AssetHandler(assets *PublicConfigHandler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, _, err := h.auth.UserIDWithCredential(r.Context(), r); err != nil {
			auth.WriteAuthFailure(w, err)
			return
		}
		w.Header().Set("Vary", "Authorization, Cookie")
		assets.assetHandler(h.manifest, true).ServeHTTP(w, r)
	})
}
