package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
)

const (
	publicConfigPath      = "/api/config/public"
	publicConfigAssetPath = "/api/config/public/assets/{key}"
	maxPublicConfigAsset  = 10 << 20

	publicConfigAssetStreams      = 8
	publicConfigAssetTimeout      = 30 * time.Second
	publicConfigAssetWriteTimeout = 30 * time.Second
	publicConfigRefreshTimeout    = 2 * time.Second
	publicConfigCacheTTL          = 30 * time.Second
	publicConfigLastGoodMaxAge    = 24 * time.Hour
	publicConfigFailureRetry      = time.Second
	publicConfigAssetCacheControl = "public, max-age=31536000, immutable"
)

var errPublicConfigRefreshInProgress = errors.New("public config refresh is already in progress")

type publicAssetView struct {
	URL string `json:"url,omitempty"`
}

type publicConfigView struct {
	Version int                        `json:"version"`
	Values  map[string]any             `json:"values"`
	Assets  map[string]publicAssetView `json:"assets"`
}

type publicConfigAssetClient interface {
	PublicConfig(context.Context, string) (bladeauth.PublicConfig, error)
	Open(context.Context, string) (io.ReadCloser, bladeauth.AssetMeta, error)
}

type PublicConfigHandler struct {
	assets            publicConfigAssetClient
	streamSlots       chan struct{}
	assetTimeout      time.Duration
	configMu          sync.Mutex
	cachedConfig      bladeauth.PublicConfig
	cachedConfigAt    time.Time
	nextConfigRefresh time.Time
	configRefreshErr  error
	configRefreshing  bool
}

func NewPublicConfigHandler(assets publicConfigAssetClient) *PublicConfigHandler {
	return &PublicConfigHandler{
		assets:       assets,
		streamSlots:  make(chan struct{}, publicConfigAssetStreams),
		assetTimeout: publicConfigAssetTimeout,
	}
}

func (h *PublicConfigHandler) ConfigHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			methodNotAllowed(w, r.Method)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		config, err := h.publicConfig(r.Context())
		if err != nil {
			w.Header().Set("Retry-After", "1")
			writeJSONError(w, http.StatusServiceUnavailable, "Public config is unavailable; retry later")
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(projectPublicConfig(config))
	})
}

func (h *PublicConfigHandler) AssetHandler() http.Handler {
	return h.assetHandler(func(r *http.Request) (bladeauth.PublicConfig, error) { return h.publicConfig(r.Context()) }, false)
}
func (h *PublicConfigHandler) assetHandler(resolve func(*http.Request) (bladeauth.PublicConfig, error), private bool) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			methodNotAllowed(w, r.Method)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		select {
		case h.streamSlots <- struct{}{}:
			defer func() { <-h.streamSlots }()
		default:
			w.Header().Set("Retry-After", "1")
			writeJSONError(w, http.StatusTooManyRequests, "Public config asset capacity is busy; retry later")
			return
		}
		if h.assets == nil {
			writeJSONError(w, http.StatusServiceUnavailable, "Public config asset service is unavailable")
			return
		}
		key := r.PathValue("key")
		if key == "" || strings.TrimSpace(key) != key {
			writeJSONError(w, http.StatusNotFound, "Public config asset is not configured")
			return
		}
		config, err := resolve(r)
		if err != nil {
			if errors.Is(err, errPublicConfigRefreshInProgress) {
				w.Header().Set("Retry-After", "1")
			}
			writeJSONError(w, http.StatusBadGateway, "Failed to request public config")
			return
		}
		ref, exists := config.Assets[key]
		assetID := publicConfigAssetID(ref)
		if !exists || assetID == "" {
			writeJSONError(w, http.StatusNotFound, "Public config asset is not configured")
			return
		}
		requestedVersion := strings.TrimSpace(r.URL.Query().Get("v"))
		if requestedVersion != "" {
			version, ok := bladeauth.ParseAssetID(requestedVersion)
			if !ok || version != assetID {
				writeJSONError(w, http.StatusNotFound, "Public config asset version is unavailable")
				return
			}
		}
		assetCtx, cancelAsset := context.WithTimeout(r.Context(), h.assetTimeout)
		defer cancelAsset()
		body, meta, err := h.assets.Open(assetCtx, assetID)
		if err != nil {
			writePublicConfigAssetError(w, err)
			return
		}
		defer body.Close()
		if meta.Size <= 0 {
			writeJSONError(w, http.StatusBadGateway, "Public config asset has an invalid size")
			return
		}
		if meta.Size > maxPublicConfigAsset {
			writeJSONError(w, http.StatusRequestEntityTooLarge, "Public config asset is too large")
			return
		}
		contentType := strings.ToLower(strings.TrimSpace(strings.Split(meta.ContentType, ";")[0]))
		if contentType == "" {
			contentType = "application/octet-stream"
		}
		etag := ""
		if meta.SHA256 != "" {
			etag = `"` + strings.Trim(meta.SHA256, `"`) + `"`
			w.Header().Set("ETag", etag)
		}
		if requestedVersion != "" {
			if private {
				w.Header().Set("Cache-Control", "private, no-store")
			} else {
				w.Header().Set("Cache-Control", publicConfigAssetCacheControl)
			}
		}
		w.Header().Set("Content-Type", contentType)
		w.Header().Set("Content-Length", fmt.Sprintf("%d", meta.Size))
		w.Header().Set("Content-Security-Policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		if etag != "" && strings.Contains(r.Header.Get("If-None-Match"), etag) {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		controller := http.NewResponseController(w)
		if err := controller.SetWriteDeadline(time.Now().Add(publicConfigAssetWriteTimeout)); err != nil && !errors.Is(err, http.ErrNotSupported) {
			log.Printf("public config: failed to set asset %q write deadline: %v", key, err)
		} else if err == nil {
			defer func() {
				if err := controller.SetWriteDeadline(time.Time{}); err != nil {
					log.Printf("public config: failed to clear asset %q write deadline: %v", key, err)
				}
			}()
		}
		w.WriteHeader(http.StatusOK)
		if _, err := io.CopyN(w, body, meta.Size); err != nil {
			log.Printf("public config: failed to stream asset %q with id %q: %v", key, assetID, err)
		}
	})
}

func (h *PublicConfigHandler) publicConfig(_ context.Context) (bladeauth.PublicConfig, error) {
	if h.assets == nil {
		return emptyPublicConfig(), nil
	}

	now := time.Now()
	h.configMu.Lock()
	if now.Before(h.nextConfigRefresh) {
		cached, cachedAt, refreshErr := h.cachedConfig, h.cachedConfigAt, h.configRefreshErr
		h.configMu.Unlock()
		if publicConfigCacheUsable(cachedAt, now) {
			return cached, nil
		}
		return bladeauth.PublicConfig{}, refreshErr
	}
	if h.configRefreshing {
		cached, cachedAt := h.cachedConfig, h.cachedConfigAt
		h.configMu.Unlock()
		if publicConfigCacheUsable(cachedAt, now) {
			return cached, nil
		}
		return bladeauth.PublicConfig{}, errPublicConfigRefreshInProgress
	}
	h.configRefreshing = true
	h.configMu.Unlock()

	refreshCtx, cancel := context.WithTimeout(context.Background(), publicConfigRefreshTimeout)
	upstream, err := h.assets.PublicConfig(refreshCtx, "agent")
	cancel()

	h.configMu.Lock()
	h.configRefreshing = false
	if err == nil {
		h.cachedConfig = upstream
		h.cachedConfigAt = time.Now()
		h.nextConfigRefresh = h.cachedConfigAt.Add(publicConfigCacheTTL)
		h.configRefreshErr = nil
		h.configMu.Unlock()
		return upstream, nil
	}
	h.configRefreshErr = err
	cached, cachedAt := h.cachedConfig, h.cachedConfigAt
	if !publicConfigCacheUsable(cachedAt, time.Now()) {
		h.nextConfigRefresh = time.Now().Add(publicConfigFailureRetry)
	} else {
		h.nextConfigRefresh = time.Now().Add(publicConfigCacheTTL)
	}
	h.configMu.Unlock()
	if publicConfigCacheUsable(cachedAt, time.Now()) {
		log.Printf("public config: use last successful Agent config: %v", err)
		return cached, nil
	}
	log.Printf("public config: Agent config is unavailable: %v", err)
	return bladeauth.PublicConfig{}, err
}

func publicConfigCacheUsable(storedAt, now time.Time) bool {
	return !storedAt.IsZero() && now.Sub(storedAt) <= publicConfigLastGoodMaxAge
}

func emptyPublicConfig() bladeauth.PublicConfig {
	return bladeauth.PublicConfig{Version: 1, Values: map[string]any{}, Assets: map[string]bladeauth.PublicAssetRef{}}
}

func projectPublicConfig(config bladeauth.PublicConfig) publicConfigView {
	result := publicConfigView{
		Version: config.Version,
		Values:  config.Values,
		Assets:  make(map[string]publicAssetView, len(config.Assets)),
	}
	if result.Version < 1 {
		result.Version = 1
	}
	if result.Values == nil {
		result.Values = map[string]any{}
	}
	for key, ref := range config.Assets {
		result.Assets[key] = publicAssetView{URL: publicConfigAssetClientURL(key, ref)}
	}
	return result
}

func publicConfigAssetClientURL(key string, ref bladeauth.PublicAssetRef) string {
	if key == "" || strings.TrimSpace(key) != key || strings.Contains(key, "/") {
		return ""
	}
	if assetID := publicConfigAssetID(ref); assetID != "" {
		return "/api/config/public/assets/" + url.PathEscape(key) + "?v=" + url.QueryEscape(assetID)
	}
	raw := strings.TrimSpace(ref.URL)
	if strings.Contains(raw, `\`) || strings.IndexFunc(raw, func(r rune) bool { return r < 0x20 || r == 0x7f }) >= 0 {
		return ""
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.IsAbs() || parsed.Host != "" || !strings.HasPrefix(parsed.Path, "/") || strings.HasPrefix(parsed.Path, "//") {
		return ""
	}
	if strings.HasPrefix(parsed.Path, "/api/v1/assets/") || strings.HasPrefix(parsed.Path, "/api/v1/branding/") {
		return ""
	}
	return raw
}

func publicConfigAssetID(ref bladeauth.PublicAssetRef) string {
	if id, ok := bladeauth.ParseAssetID(ref.ID); ok {
		return id
	}
	id, _ := bladeauth.ParseAssetID(ref.URL)
	return id
}

func writePublicConfigAssetError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, bladeauth.ErrAssetNotFound):
		writeJSONError(w, http.StatusNotFound, "Public config asset is unavailable")
	case errors.Is(err, bladeauth.ErrServiceKeyRequired), errors.Is(err, bladeauth.ErrAssetForbidden):
		writeJSONError(w, http.StatusServiceUnavailable, "OAuth service key cannot read public config assets")
	default:
		writeJSONError(w, http.StatusBadGateway, "Failed to request public config asset")
	}
}
