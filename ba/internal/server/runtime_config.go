package server

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/modelcatalog"
	"github.com/blade-hq/blade-agent/ba/internal/host/userprefs"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

var errModelsUpstreamUnavailable = errors.New("模型配置暂不可用")

const (
	runtimeConfigPath = "/api/config"
	modelsConfigPath  = "/api/config/models"

	preferenceRuntimeModelConfig = "llm.runtime_config"
	preferenceASRSettings        = "asr.settings"
	preferenceNavSettings        = "nav.runtime_config"
	preferenceSentrySettings     = "sentry.runtime_config"
	preferenceSiteVisits         = "site_visits.runtime_config"
	preferenceSiteNotice         = "site_notice.runtime_config"

	// Service endpoints come from the deployment projection, not ad-hoc
	// variables, so hub/os availability matches what Python reports.
	serviceEnvHub = "BLADE_SERVICE_HUB_URL"
	serviceEnvOS  = "BLADE_SERVICE_OS_URL"
)

// RuntimeConfig is the startup feature-switch payload. Field order and presence
// match the Python model so the frontend reads the same object.
type RuntimeConfig struct {
	SentryDsn            string     `json:"sentryDsn"`
	SentryEnvironment    string     `json:"sentryEnvironment"`
	ASREnabled           bool       `json:"asrEnabled"`
	ASRProvider          string     `json:"asrProvider"`
	GISMapURL            string     `json:"gisMapUrl"`
	BladeOSPath          string     `json:"bladeOsPath"`
	PublicSharingEnabled bool       `json:"publicSharingEnabled"`
	MemoryEnabled        bool       `json:"memoryEnabled"`
	CheckpointsEnabled   bool       `json:"checkpointsEnabled"`
	NavTabs              []NavTab   `json:"navTabs"`
	SiteVisitsVisible    bool       `json:"siteVisitsVisible"`
	SiteNotice           SiteNotice `json:"siteNotice"`
	HubEnabled           bool       `json:"hubEnabled"`
	OSEnabled            bool       `json:"osEnabled"`
}

// SiteNotice is the administrator-configured banner shown on the home page.
// notice_id changes whenever the admin saves new content, which is what makes a
// previously dismissed notice show up again for every user.
type SiteNotice struct {
	Enabled  bool   `json:"enabled"`
	Title    string `json:"title"`
	Body     string `json:"body"`
	NoticeID string `json:"notice_id"`
}

// NavTab is one administrator-configured navigation entry. Every field is
// always serialised: the frontend reads them unconditionally and treats an
// empty string as "use the built-in default".
type NavTab struct {
	ID       string `json:"id"`
	Visible  bool   `json:"visible"`
	Name     string `json:"name"`
	Icon     string `json:"icon"`
	OpenMode string `json:"open_mode"`
	URL      string `json:"url"`
}

// RuntimeConfigHandler serves the startup configuration routes.
//
// Every stored preference read degrades to a default instead of failing the
// request: the frontend swallows errors from GET /api/config, so a 5xx here
// would silently disable feature switches instead of surfacing a problem.
// GET /api/config/models is unchanged in shape - it returns the payload Python
// produced, cached for one refresh window.
type RuntimeConfigHandler struct {
	prefs   *userprefs.Store
	catalog *modelcatalog.Service
	auth    *auth.Client
	env     func(string) string
	now     func() time.Time
}

// NewRuntimeConfigHandler wires the handler.
func NewRuntimeConfigHandler(prefs *userprefs.Store, catalog *modelcatalog.Service, authClient *auth.Client) *RuntimeConfigHandler {
	return &RuntimeConfigHandler{
		prefs:   prefs,
		catalog: catalog,
		auth:    authClient,
		env:     os.Getenv,
		now:     time.Now,
	}
}

// serviceConfigured mirrors optional_service_url: an empty or whitespace-only
// value means the optional service is not part of this deployment.
func (h *RuntimeConfigHandler) serviceConfigured(name string) bool {
	return strings.TrimSpace(h.env(name)) != ""
}

// Handler serves GET /api/config. The route stays readable without a session
// because the frontend calls it before login completes.
func (h *RuntimeConfigHandler) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth.ApplyCORS(w, r)
		w.Header().Set("Cache-Control", "no-store")
		if r.Method != http.MethodGet {
			methodNotAllowed(w, http.MethodGet)
			return
		}
		writeUserJSON(w, http.StatusOK, h.runtimeConfig(r.Context()))
	})
}

func (h *RuntimeConfigHandler) runtimeConfig(ctx context.Context) RuntimeConfig {
	sentry := h.sentrySettings(ctx)
	asr := h.asrSettings(ctx)
	return RuntimeConfig{
		SentryDsn:            sentry.DSN,
		SentryEnvironment:    sentry.Environment,
		ASREnabled:           asr.Enabled,
		ASRProvider:          asr.Provider,
		GISMapURL:            h.env("BLADE_GIS_MAP_URL"),
		BladeOSPath:          h.env("BLADE_OS_PATH"),
		PublicSharingEnabled: strings.EqualFold(h.env("BLADE_PUBLIC_SHARING"), "true"),
		MemoryEnabled:        true,
		CheckpointsEnabled:   strings.EqualFold(h.env("BLADE_CHECKPOINTS_ENABLED"), "true"),
		NavTabs:              h.navTabs(ctx),
		SiteVisitsVisible:    h.siteVisitsVisible(ctx),
		SiteNotice:           h.siteNotice(ctx),
		HubEnabled:           h.serviceConfigured(serviceEnvHub),
		OSEnabled:            h.serviceConfigured(serviceEnvOS),
	}
}

type sentrySettings struct {
	DSN         string `json:"dsn"`
	Environment string `json:"environment"`
}

// resolveSentryEnvironment falls back to the release-derived label so a
// deployment without SENTRY_ENVIRONMENT still reports a stable environment.
func (h *RuntimeConfigHandler) resolveSentryEnvironment(configured string) string {
	if environment := strings.TrimSpace(configured); environment != "" {
		return environment
	}
	release := strings.TrimPrefix(strings.TrimSpace(h.env("BLADE_AGENT_VERSION")), "v")
	if release == "" {
		release = "development"
	}
	if release == "development" || release == "DEV" {
		return "development"
	}
	return "production"
}

// sentrySettings mirrors SentrySettingsStore.load: a saved object replaces the
// environment entirely, including a deliberately cleared DSN that must keep
// reporting disabled. Only an unreadable or absent value falls back to env.
func (h *RuntimeConfigHandler) sentrySettings(ctx context.Context) sentrySettings {
	fallback := sentrySettings{
		DSN:         strings.TrimSpace(h.env("SENTRY_DSN")),
		Environment: h.resolveSentryEnvironment(h.env("SENTRY_ENVIRONMENT")),
	}
	raw, ok, err := h.prefs.Preference(ctx, platformUserID, preferenceSentrySettings)
	if err != nil || !ok {
		return fallback
	}
	var saved struct {
		SchemaVersion int    `json:"schema_version"`
		DSN           string `json:"dsn"`
		Environment   string `json:"environment"`
	}
	if json.Unmarshal([]byte(raw), &saved) != nil {
		return fallback
	}
	return sentrySettings{
		DSN:         strings.TrimSpace(saved.DSN),
		Environment: h.resolveSentryEnvironment(saved.Environment),
	}
}

// asrSettings decides availability with the same provider-specific rule Python
// uses: qwen needs a base URL, volcengine needs an API key.
type asrSettings struct {
	Provider string
	BaseURL  string
	APIKey   string
	Enabled  bool
}

func (h *RuntimeConfigHandler) asrSettings(ctx context.Context) asrSettings {
	settings := asrSettings{Provider: "volcengine"}
	raw, ok, err := h.prefs.Preference(ctx, platformUserID, preferenceASRSettings)
	if err == nil && ok {
		var stored struct {
			Provider string `json:"provider"`
			BaseURL  string `json:"base_url"`
			APIKey   string `json:"api_key"`
		}
		if json.Unmarshal([]byte(raw), &stored) == nil {
			if provider := strings.TrimSpace(stored.Provider); provider != "" {
				settings.Provider = provider
			}
			settings.BaseURL = strings.TrimSpace(stored.BaseURL)
			settings.APIKey = strings.TrimSpace(stored.APIKey)
		}
	}
	switch strings.ToLower(settings.Provider) {
	case "qwen":
		settings.Enabled = settings.BaseURL != ""
	case "volcengine":
		settings.Enabled = settings.APIKey != ""
	}
	return settings
}

// navTabs reads the same envelope the admin store writes. A bare array is not
// accepted: nothing produces that shape, so treating it as empty keeps a
// corrupt row visible instead of half-applying it.
func (h *RuntimeConfigHandler) navTabs(ctx context.Context) []NavTab {
	tabs := []NavTab{}
	raw, ok, err := h.prefs.Preference(ctx, platformUserID, preferenceNavSettings)
	if err != nil || !ok {
		return tabs
	}
	var envelope struct {
		SchemaVersion int      `json:"schema_version"`
		Tabs          []NavTab `json:"tabs"`
	}
	if json.Unmarshal([]byte(raw), &envelope) != nil {
		return []NavTab{}
	}
	if envelope.Tabs == nil {
		return tabs
	}
	return envelope.Tabs
}

func (h *RuntimeConfigHandler) siteVisitsVisible(ctx context.Context) bool {
	raw, ok, err := h.prefs.Preference(ctx, platformUserID, preferenceSiteVisits)
	if err != nil || !ok {
		return false
	}
	var stored struct {
		Visible bool `json:"visible"`
	}
	if json.Unmarshal([]byte(raw), &stored) != nil {
		return false
	}
	return stored.Visible
}

// siteNotice reads the same envelope the admin store writes. A corrupt row
// degrades to "no notice" rather than failing the request: the frontend
// swallows errors from GET /api/config, so a 5xx here would hide every other
// switch as well. Text without content is never considered showable.
func (h *RuntimeConfigHandler) siteNotice(ctx context.Context) SiteNotice {
	raw, ok, err := h.prefs.Preference(ctx, platformUserID, preferenceSiteNotice)
	if err != nil || !ok {
		return SiteNotice{}
	}
	var stored struct {
		SchemaVersion int    `json:"schema_version"`
		Enabled       bool   `json:"enabled"`
		Title         string `json:"title"`
		Body          string `json:"body"`
		NoticeID      string `json:"notice_id"`
	}
	if json.Unmarshal([]byte(raw), &stored) != nil {
		return SiteNotice{}
	}
	title := strings.TrimSpace(stored.Title)
	body := strings.TrimSpace(stored.Body)
	if !stored.Enabled || (title == "" && body == "") {
		return SiteNotice{}
	}
	return SiteNotice{
		Enabled:  true,
		Title:    title,
		Body:     body,
		NoticeID: strings.TrimSpace(stored.NoticeID),
	}
}

// ModelsHandler serves GET /api/config/models from the cache.
//
// The response body is produced by Python and returned verbatim, so provider
// probing, override rules, label disambiguation and per-user trimming all stay
// exactly as before. Go appends the authenticated user’s personal models after the cache lookup.
func (h *RuntimeConfigHandler) ModelsHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth.ApplyCORS(w, r)
		w.Header().Set("Cache-Control", "no-store")
		if r.Method != http.MethodGet {
			methodNotAllowed(w, http.MethodGet)
			return
		}
		scope := h.scope(r)
		key, err := h.cacheKey(r.Context(), scope)
		var payload string
		if err == nil {
			payload, err = h.catalog.Payload(r.Context(), key, scope)
		}
		if err != nil {
			// Payload already asked Python for an uncached key, so retrying here
			// would double the round trips on every request while it is down.
			// An empty model list would read as "nothing configured", which
			// hides the failure, so report it explicitly.
			writeJSONError(w, http.StatusBadGateway, "模型配置暂不可用，请稍后重试")
			return
		}
		if scope.UserID != "" && h.prefs != nil {
			personal, personalErr := h.prefs.PersonalModels(r.Context(), scope.UserID)
			if personalErr != nil {
				writeJSONError(w, http.StatusServiceUnavailable, "个人模型暂不可用，请稍后重试")
				return
			}
			if len(personal) > 0 {
				payload, err = appendPersonalModels(payload, personal)
				if err != nil {
					writeJSONError(w, http.StatusBadGateway, "模型配置暂不可用，请稍后重试")
					return
				}
			}
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(payload))
	})
}

func appendPersonalModels(payload string, personal []userprefs.PersonalModel) (string, error) {
	var config map[string]json.RawMessage
	if err := json.Unmarshal([]byte(payload), &config); err != nil {
		return "", err
	}
	var models []json.RawMessage
	if err := json.Unmarshal(config["models"], &models); err != nil {
		return "", err
	}
	for _, model := range personal {
		entry, err := json.Marshal(map[string]any{
			"id": model.ID, "label": model.Model + "（个人）",
			"inputModalities": []string{"text"}, "supportsImage": false, "thinkingAvailable": false,
		})
		if err != nil {
			return "", err
		}
		models = append(models, entry)
	}
	encoded, err := json.Marshal(models)
	if err != nil {
		return "", err
	}
	config["models"] = encoded
	encoded, err = json.Marshal(config)
	return string(encoded), err
}

// scope identifies the caller. Anonymous and authenticated callers get
// different payloads, so they must never share a cache entry.
func (h *RuntimeConfigHandler) scope(r *http.Request) modelcatalog.Scope {
	if h.auth == nil {
		return modelcatalog.Scope{Key: "anonymous"}
	}
	userID, credential, err := h.auth.UserIDWithCredential(r.Context(), r)
	if err != nil || userID == "" {
		return modelcatalog.Scope{Key: "anonymous"}
	}
	return modelScope(userID, credential.Token)
}

func modelScope(userID, token string) modelcatalog.Scope {
	return modelcatalog.Scope{
		Key:    "user:" + shortScopeHash(userID+"\x00"+token),
		UserID: userID,
		Token:  token,
		Header: map[string]string{"X-User-ID": userID},
	}
}

func (h *RuntimeConfigHandler) validateInputModel(ctx context.Context, userID, token, model string, explicit bool) error {
	scope := modelScope(userID, token)
	key, err := h.cacheKey(ctx, scope)
	if err != nil {
		return err
	}
	payload, err := h.catalog.FreshPayload(ctx, key, scope)
	if err != nil {
		return err
	}
	return modelcatalog.ValidateSelection(payload, model, explicit)
}

// cacheKey mixes the caller's scope with the stored runtime model
// configuration, so an administrator changing a provider invalidates the entry
// immediately instead of waiting out the refresh window.
func (h *RuntimeConfigHandler) cacheKey(ctx context.Context, scope modelcatalog.Scope) (string, error) {
	configuration := ""
	raw, ok, err := h.prefs.Preference(ctx, platformUserID, preferenceRuntimeModelConfig)
	if err != nil {
		return "", err
	}
	if ok {
		configuration = raw
	}
	sum := sha256.Sum256([]byte(scope.Key + "\x00" + configuration))
	return hex.EncodeToString(sum[:])[:32], nil
}

func shortScopeHash(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:])[:16]
}

// modelsUpstream adapts the Python worker pool into the cache's refresh hook.
// A nil client means the route has no Python to fall back to, so the cache
// reports a normal upstream failure instead of dereferencing it.
func modelsUpstream(client *serverapi.Client) modelcatalog.Upstream {
	return func(ctx context.Context, scope modelcatalog.Scope) (string, error) {
		if client == nil {
			return "", errModelsUpstreamUnavailable
		}
		payload, err := client.ModelsConfig(ctx, serverapi.ModelsScope{
			UserID: scope.UserID,
			Token:  scope.Token,
			Header: scope.Header,
		})
		if err != nil {
			return "", err
		}
		return string(payload), nil
	}
}
