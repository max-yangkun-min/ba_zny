package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"syscall"
	"time"

	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"

	"github.com/blade-hq/blade-agent/ba/internal/accesslog"
	"github.com/blade-hq/blade-agent/ba/internal/admission"
	"github.com/blade-hq/blade-agent/ba/internal/apprpc"
	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/config"
	"github.com/blade-hq/blade-agent/ba/internal/db"
	"github.com/blade-hq/blade-agent/ba/internal/diag"
	"github.com/blade-hq/blade-agent/ba/internal/host/agentboard"
	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"github.com/blade-hq/blade-agent/ba/internal/host/sandboxmetrics"
	"github.com/blade-hq/blade-agent/ba/internal/host/sandboxports"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionconsole"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/host/topicassets"
	"github.com/blade-hq/blade-agent/ba/internal/host/userprefs"
	"github.com/blade-hq/blade-agent/ba/internal/host/workspace"
	"github.com/blade-hq/blade-agent/ba/internal/metrics"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	bsspb "github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
	"github.com/blade-hq/blade-agent/ba/internal/runnerstream"
	"github.com/blade-hq/blade-agent/ba/internal/sessioncap"
	"github.com/blade-hq/blade-agent/ba/internal/socketiogateway"
	"github.com/blade-hq/blade-agent/ba/internal/visits"
	"github.com/redis/go-redis/v9"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
)

type notFound struct {
	Error string `json:"error"`
}

func daemonBackedRuntime(runtimeType string) bool {
	switch strings.ToLower(strings.TrimSpace(runtimeType)) {
	case "daemon", "native":
		return true
	default:
		return false
	}
}

// daemonAwareHandler prevents a desktop-backed session from being interpreted
// as a local filesystem request during the stage-1 cut-over. The daemon RPC
// adapter belongs to the later daemon migration; the Python handlers that used
// to provide that adapter are intentionally removed by #2226. Until that
// adapter exists, return a bounded 501 instead of proxying to a route that no
// longer exists. A runtime lookup failure is a 503 and never falls through to
// local disk, because doing so could read or mutate the wrong workspace.
func daemonAwareHandler(next http.Handler, reader *sessions.Reader) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("session_id")
		if id == "" {
			parts := splitPath(r.URL.Path)
			for i, part := range parts {
				if part == "sessions" && i+1 < len(parts) {
					id = parts[i+1]
					break
				}
			}
		}
		if id == "" {
			next.ServeHTTP(w, r)
			return
		}
		if reader == nil {
			serveRuntimeUnavailable(w, http.StatusServiceUnavailable, "session runtime routing is unavailable")
			return
		}
		runtime, err := reader.GetRuntime(r.Context(), id)
		if err != nil {
			serveRuntimeUnavailable(w, http.StatusServiceUnavailable, "session runtime routing is unavailable")
			return
		}
		if runtime != nil && daemonBackedRuntime(runtime.RuntimeType) {
			// The runtime type is authoritative even if a partially-written or
			// legacy row has no daemon_id. Never reinterpret a desktop session as
			// a local filesystem request. A later daemon RPC adapter can replace
			// this bounded response without changing route ownership.
			serveRuntimeUnavailable(w, http.StatusNotImplemented, "desktop workspace routes are not available in this migration")
			return
		}
		next.ServeHTTP(w, r)
	})
}

// daemonAwareAfterAuth composes the runtime classifier inside an already
// configured session ACL.  Runtime type is sensitive routing metadata: an
// unauthenticated caller must receive the normal auth response before we
// query session_runtime (otherwise 501/503 differences reveal whether an
// arbitrary session is desktop-backed or whether its routing row is broken).
func daemonAwareAfterAuth(
	next http.Handler,
	reader *sessions.Reader,
	protect func(http.Handler) http.Handler,
) http.Handler {
	if protect == nil {
		return daemonAwareHandler(next, reader)
	}
	return protect(daemonAwareHandler(next, reader))
}

func serveRuntimeUnavailable(w http.ResponseWriter, status int, detail string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{
		"detail": detail,
	})
}

// routes is the single source of truth for Go-owned paths. Each migration adds
// a route here and gets both dispatch and nginx configuration from this list.
// Dynamic segments use the {name} spelling understood by routeMatch. The
// history slice intentionally owns GET only: writes and unrelated methods stay
// on Python during the incremental cut-over.
type route struct {
	name           string
	path           string // Named segments may have a literal action suffix.
	methods        []string
	handler        http.Handler
	excludedValues map[string]map[string]struct{}
	// A catch-all route otherwise swallows every dynamic prefix it also
	// matches. The SPA fallback must never answer /api/, /frontend_config/ or
	// /static/: those are dynamic endpoints, and a JSON 404 that turns into
	// HTML makes a mistyped API call look like a successful page load.
	excludedPrefixes []string
	publicSharing    bool
	// A few Python endpoints deliberately register both slash spellings. Those
	// routes must not be canonicalized by the generic trailing-slash redirect.
	acceptTrailingSlash bool
	// templateOwned marks a route whose nginx location is written by hand in
	// docker/runtime/nginx.conf.template rather than generated here. Generating
	// one as well would emit a second, unreachable location: the template's
	// `^~` prefix wins over any regex this generator can produce.
	templateOwned bool
	// A catch-all action route (for example files/{path...}/rename) overlaps
	// the generic files route in nginx. Its location must dispatch the generic
	// route's read/write methods as well, while Go still chooses the precise
	// handler from methods above.
	nginxMethods []string
}

const (
	userPreferencesPath   = "/api/user/preferences"
	userPreferencePath    = "/api/user/preferences/{key}"
	pluginToolsPath       = "/api/sessions/{session_id}/plugin-tools/{operation}"
	persistentDefaultPath = "/api/users/me/preferences/sandbox.persistent_default"
	envBucketsPath        = "/api/user/env-buckets"
	envBucketPath         = "/api/user/env-buckets/{bucket...}"
)

var routes = []route{
	{name: "sandbox_execute", path: "/api/sandbox/execute", methods: []string{http.MethodPost}},
	{name: "app_tools_connect", path: "/api/app-tools/connect", methods: []string{http.MethodGet}},
	{path: "/socket.io", acceptTrailingSlash: true, methods: []string{http.MethodGet, http.MethodPost, http.MethodOptions}},
	{path: "/api/plugins/catalog", methods: []string{http.MethodGet}},
	{path: pluginConfigPath, methods: []string{http.MethodGet, http.MethodPut}},
	{path: pluginConfigPreparePath, methods: []string{http.MethodPost}},
	{path: pluginFilesPath, methods: []string{http.MethodGet, http.MethodPut}},
	{path: "/api/plugin-mentions/{operation}", methods: []string{http.MethodPost}},
	{path: pluginToolsPath, methods: []string{http.MethodPost}},
	{path: pluginHostPath, methods: []string{http.MethodGet, http.MethodPost}},
	{path: "/api/sessions/console", methods: []string{http.MethodGet}},
	{path: "/api/sessions/console/sandboxes", methods: []string{http.MethodGet}},
	{path: "/api/sessions/console/users", methods: []string{http.MethodGet}},
	{path: "/api/sessions/console/snapshot", methods: []string{http.MethodGet}},
	{path: "/api/sessions/console/{console_id}/series", methods: []string{http.MethodGet}},
	{
		name:    "sessions_extra_info_by_task",
		path:    "/api/sessions/extra_info/by_task/{task_id}",
		methods: []string{http.MethodGet},
	},
	{
		name:    "sessions_extra_info_upsert",
		path:    "/api/sessions/{session_id}/upset_extra_info",
		methods: []string{http.MethodPost},
	},
	{
		name:    "sessions_extra_info",
		path:    "/api/sessions/{session_id}/extra_info",
		methods: []string{http.MethodGet},
	},
	{
		name:    "sessions_list",
		path:    sessionListPath,
		methods: []string{http.MethodGet},
	},
	{
		name:    "sessions_detail",
		path:    sessionDetailPath,
		methods: []string{http.MethodGet},
		excludedValues: map[string]map[string]struct{}{
			"session_id": {
				"console":         {},
				"import":          {},
				"preview-import":  {},
				"with-skill-data": {},
			},
		},
	},
	{path: "/api/sessions/{session_id}/messages", methods: []string{http.MethodGet}},
	{name: "sessions_turn_index", path: "/api/sessions/{session_id}/turn-index", methods: []string{http.MethodGet}},
	{name: "sessions_turn_commands", path: "/api/sessions/{session_id}/turn-commands", methods: []string{http.MethodGet}},
	{
		name:    "sessions_turns",
		path:    "/api/sessions/{session_id}/turns",
		methods: []string{http.MethodGet},
	},
	{path: "/api/sessions/{session_id}/history", methods: []string{http.MethodGet}},
	{path: "/api/sessions/{session_id}/media/{asset_id}", methods: []string{http.MethodGet}},
	{path: "/api/search", methods: []string{http.MethodGet}},
	{path: topicAssetsPath, methods: []string{http.MethodGet}},
	{path: topicAssetFilePath, methods: []string{http.MethodGet, http.MethodDelete}},
	{path: topicAssetUploadPath, methods: []string{http.MethodPost}},
	{path: topicAssetFoldersPath, methods: []string{http.MethodPost}},
	{path: topicAgentFilesPath, methods: []string{http.MethodGet, http.MethodPost}},
	{path: topicAgentContentPath, methods: []string{http.MethodGet}},
	{path: topicAgentSubmitPath, methods: []string{http.MethodPost}},
	{path: "/api/sessions/{session_id}/ls", methods: []string{http.MethodGet}, acceptTrailingSlash: true},
	{path: "/api/sessions/{session_id}/ls/{workspace_path...}", methods: []string{http.MethodGet}},
	{path: "/api/sessions/{session_id}/files/{file_path...}/rename", methods: []string{http.MethodPost}, nginxMethods: []string{http.MethodGet, http.MethodPut, http.MethodDelete, http.MethodPost}},
	{path: "/api/sessions/{session_id}/files/{file_path...}/copy", methods: []string{http.MethodPost}, nginxMethods: []string{http.MethodGet, http.MethodPut, http.MethodDelete, http.MethodPost}},
	{path: "/api/sessions/{session_id}/files/{file_path...}", methods: []string{http.MethodGet}},
	{path: "/api/sessions/{session_id}/files/{file_path...}", methods: []string{http.MethodPut}},
	{path: "/api/sessions/{session_id}/files/{file_path...}", methods: []string{http.MethodDelete}},
	{path: "/api/sessions/{session_id}/serve/{file_path...}", methods: []string{http.MethodGet}},
	{path: "/api/sessions/{session_id}/download-dir/{workspace_path...}", methods: []string{http.MethodGet}},
	{path: "/api/sessions/{session_id}/upload", methods: []string{http.MethodPost}, acceptTrailingSlash: true},
	{path: "/api/sessions/{session_id}/upload/{workspace_path...}", methods: []string{http.MethodPost}},
	{path: "/api/sessions/{session_id}/share-file", methods: []string{http.MethodPost}},
	{path: "/api/sessions/{session_id}/checkpoints", methods: []string{http.MethodGet}},
	{path: "/api/sessions/{session_id}/export", methods: []string{http.MethodGet}},
	{name: "session_share_create", path: "/api/sessions/{session_id}/share", methods: []string{http.MethodPost}, publicSharing: true},
	{name: "session_share_revoke", path: "/api/sessions/{session_id}/share/{token}", methods: []string{http.MethodDelete}, publicSharing: true},
	{name: "public_share", path: "/api/share/{token}", methods: []string{http.MethodGet}, publicSharing: true},
	{name: "public_share_image", path: "/api/share/{token}/media/{asset_id}", methods: []string{http.MethodGet}, publicSharing: true},
	// User settings address a user, not a session, so they never enter owner
	// routing. Both spellings of the preference path stay separate routes:
	// "/api/user/..." and "/api/users/me/..." are different paths in Python.
	{name: "user_preferences", path: userPreferencesPath, methods: []string{http.MethodGet}},
	{name: "user_preference", path: userPreferencePath, methods: []string{http.MethodGet, http.MethodPut}},
	{name: "user_persistent_default", path: persistentDefaultPath, methods: []string{http.MethodGet, http.MethodPut}},
	// The collection location also matches the trailing-slash spelling, which
	// Python routes to its bucket handler with an empty name. Without the write
	// methods here, nginx would send those two to the removed Python route.
	{name: "user_env_buckets", path: envBucketsPath, methods: []string{http.MethodGet},
		nginxMethods: []string{http.MethodGet, http.MethodPut, http.MethodDelete}},
	{name: "user_env_bucket", path: envBucketPath, methods: []string{http.MethodGet, http.MethodPut, http.MethodDelete}},
	// Effective user configuration is proxied from blade-oauth rather than read
	// from this deployment's database; see user_config.go.
	{name: "user_config", path: userConfigPath, methods: []string{http.MethodGet}},
	{name: "public_config", path: publicConfigPath, methods: []string{http.MethodGet}},
	// Task counts for the project list; the per-project board-tasks route and
	// every other agent-board route stay on Python.
	{name: "agent_board_task_summary", path: boardTaskSummaryPath, methods: []string{http.MethodGet}},
	{name: "public_config_asset", path: publicConfigAssetPath, methods: []string{http.MethodGet}},
	// The sandbox development port proxy. Its nginx location is the template's
	// hand-written `^~ /proxy/` prefix, so nothing is generated for these two;
	// the entries exist so the Go router owns the paths and the development
	// fallback stops handing them to Python.
	{
		name: "sandbox_port_proxy", path: sandboxPortProxyPath,
		methods: sandboxPortProxyMethods, templateOwned: true,
	},
	{
		name: "sandbox_port_proxy_path", path: sandboxPortProxyDeepPath,
		methods: sandboxPortProxyMethods, templateOwned: true,
	},
	// The anonymous statistics endpoint is registered here for one reason: it
	// makes nginx dispatch the path to Go instead of Python. The request itself
	// is answered by visits.Gateway in front of owner routing, admission and the
	// fallback, so the endpoint never enters the authentication chain (see Run).
	//
	// Every method is dispatched to Go — Python has no such route, and an
	// unsupported method has to be a 405 from the handler that owns the path
	// instead of a 404 from the fallback.
	{
		name:         "site_visits",
		path:         visits.Path,
		methods:      []string{http.MethodGet, http.MethodPost},
		nginxMethods: []string{http.MethodGet, http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete, http.MethodHead, http.MethodOptions},
	},
	// Prometheus scrape target. This route exists so nginx dispatches /metrics to
	// the gateway rather than to the Python fallback: the gateway is the single
	// exporter and folds Python's own body into its response. Without an entry
	// here the path is not Go-owned, so a scrape would silently reach Python and
	// the gateway's counters would never be collected at all.
	//
	// It is deliberately not in the admission pools. A scrape every 15-60s is
	// negligible, and charging it to the control pool would make a busy gateway
	// drop its own metrics exactly when they matter most. HEAD is included so a
	// liveness probe can check the endpoint without pulling the body.
	{
		name:    "metrics",
		path:    "/metrics",
		methods: []string{http.MethodGet, http.MethodHead},
	},
	// SPA deep links (for example /chat/{session_id}) have no file on disk, so
	// the gateway answers them with the built index.html and the application
	// routes itself. This entry is last because it matches almost everything;
	// every specific route above wins by being tested first. The excluded
	// prefixes keep dynamic endpoints out of it, and HEAD is included because a
	// page probe that receives 405 while GET returns 200 reads as an outage.
	//
	// nginx sends only paths with no file behind them here, but a direct
	// `ba serve` or a future deployment can reach this route with any path, and
	// answering a dynamic endpoint with the app shell is a silent failure: the
	// client sees HTML where it expects JSON. The list therefore stands on its
	// own; nothing outside this file mirrors it.
	{
		name:          "spa_fallback",
		path:          SPAFallbackPath,
		methods:       []string{http.MethodGet, http.MethodHead},
		templateOwned: true,
		excludedPrefixes: []string{
			"/api", "/api-registry", "/frontend_config", "/static", "/socket.io",
			"/proxy", "/app-proxy", "/ws", "/docs", "/assets",
		},
	},
}

// Action endpoints retain their literal suffix after the named segment.
func routeParameter(part string) (name, suffix string, ok bool) {
	if !strings.HasPrefix(part, "{") {
		return "", "", false
	}
	end := strings.IndexByte(part, '}')
	if end < 2 {
		return "", "", false
	}
	name, suffix = part[1:end], part[end+1:]
	if strings.ContainsAny(name, "{}") || strings.ContainsAny(suffix, "{}") || suffix != "" && !strings.HasPrefix(suffix, ":") {
		return "", "", false
	}
	return name, suffix, true
}

func routeMatch(pattern, path string) (map[string]string, bool) {
	patternParts := splitPath(pattern)
	pathParts := splitPath(path)
	values := make(map[string]string)
	pathIndex := 0
	for i, part := range patternParts {
		if strings.HasPrefix(part, "{") && strings.HasSuffix(part, "...}") {
			name := strings.TrimSuffix(strings.TrimPrefix(part, "{"), "...}")
			if name == "" || strings.ContainsAny(name, "{}") {
				return nil, false
			}
			remaining := len(patternParts) - i - 1
			if len(pathParts)-pathIndex < remaining {
				return nil, false
			}
			end := len(pathParts) - remaining
			wildcard := strings.Join(pathParts[pathIndex:end], "/")
			// A path converter is introduced by a slash. An empty value is
			// therefore valid only when that separator is present in the URL;
			// otherwise /files/rename would incorrectly match the empty path in
			// /files/{file_path...}/rename. Keep the distinction that splitPath
			// intentionally removes for ordinary route comparisons.
			// Starlette's `path` converter retains a trailing slash in a
			// non-empty value. Preserve it for handlers that normalize paths
			// themselves instead of silently changing the requested object.
			// splitPath removes the final delimiter so ordinary route matching
			// can apply a single slash policy. For a path converter, however,
			// that delimiter is part of the captured value whenever the
			// converter already has at least one segment. Thus `/files//`
			// captures `/`, while `/files/` captures the empty string.
			if remaining == 0 && end > pathIndex && strings.HasSuffix(path, "/") {
				wildcard += "/"
			}
			if wildcard == "" && !emptyWildcardSeparator(path, pathParts, pathIndex, remaining) {
				return nil, false
			}
			values[name] = wildcard
			pathIndex = end
			continue
		}
		if pathIndex >= len(pathParts) {
			return nil, false
		}
		if strings.HasPrefix(part, "{") {
			name, suffix, valid := routeParameter(part)
			if !valid || strings.ContainsAny(name, "{}.") || !strings.HasSuffix(pathParts[pathIndex], suffix) {
				return nil, false
			}
			value := strings.TrimSuffix(pathParts[pathIndex], suffix)
			// Starlette's string converter is `[^/]+`; an empty segment is
			// never a valid dynamic value (notably, it must not produce an
			// owned route for `/api/sessions//...`).
			if value == "" {
				return nil, false
			}
			values[name] = value
			pathIndex++
			continue
		}
		if part != pathParts[pathIndex] {
			return nil, false
		}
		pathIndex++
	}
	if pathIndex != len(pathParts) {
		return nil, false
	}
	return values, true
}

// emptyWildcardSeparator reports whether an empty path-converter value was
// explicitly delimited in the request. For a final converter this is the
// trailing slash (/files/); for a converter followed by a literal it is the
// empty segment in /files//rename. Without this check, the segment-oriented
// matcher would collapse /files/rename into the rename route with an empty
// file path, unlike Starlette's path converter.
func emptyWildcardSeparator(path string, pathParts []string, pathIndex, remaining int) bool {
	if remaining == 0 {
		if !strings.HasSuffix(path, "/") {
			return false
		}
		prefix := "/" + strings.Join(pathParts[:pathIndex], "/")
		trimmed := strings.TrimSuffix(path, "/")
		// For a root-level converter (`/{path...}`), the mandatory slash is
		// the entire request and splitPath has no segment to retain.
		return trimmed == prefix || (pathIndex == 0 && path == "/")
	}
	return pathIndex < len(pathParts) && pathParts[pathIndex] == ""
}

func splitPath(path string) []string {
	trimmed := strings.TrimPrefix(path, "/")
	trimmed = strings.TrimSuffix(trimmed, "/")
	if trimmed == "" {
		return nil
	}
	return strings.Split(trimmed, "/")
}

func ownsRoute(r *http.Request) bool {
	return ownsRouteIn(routes, r)
}

// routeServesRequest reports whether a route entry owns this request.  The
// search fallback on the session list hands a matching request back to Python;
// both the ownership decision and the handler lookup must agree, or a request
// that "belongs to Python" still reaches the Go handler.
func routeServesRequest(candidate route, r *http.Request) bool {
	return routeMatches(candidate, r.URL.Path)
}

func ownsRouteIn(table []route, r *http.Request) bool {
	for _, candidate := range table {
		if !routeServesRequest(candidate, r) {
			continue
		}
		for _, method := range candidate.methods {
			if method == r.Method {
				return true
			}
		}
	}
	return false
}

// routeForPath reports whether path belongs to a Go-owned endpoint regardless
// of the request method.  FastAPI's default redirect_slashes behavior applies
// before method dispatch, so a trailing slash must be canonicalized even for a
// method that will eventually receive a 405 response.
func routeForPath(path string) bool {
	return routeForPathIn(routes, path)
}

func routeForPathIn(table []route, path string) bool {
	for _, candidate := range table {
		if routeMatches(candidate, path) {
			return true
		}
	}
	return false
}

func redirectTrailingSlash(w http.ResponseWriter, r *http.Request) bool {
	return redirectTrailingSlashIn(routes, w, r)
}

func redirectTrailingSlashIn(table []route, w http.ResponseWriter, r *http.Request) bool {
	if r.URL.Path == "/" || !strings.HasSuffix(r.URL.Path, "/") {
		return false
	}
	// A method that is already accepted by the slash spelling must be served as
	// requested.  This is important for final path converters: `/files/a/` is a
	// real file-path request, not an alias for `/files/a`.
	if ownsRouteIn(table, r) {
		return false
	}
	canonical := strings.TrimSuffix(r.URL.Path, "/")
	canonicalRequest := r.Clone(r.Context())
	canonicalRequest.URL = cloneURL(r.URL)
	canonicalRequest.URL.Path = canonical
	canonicalRequest.URL.RawPath = ""
	if !ownsRouteIn(table, canonicalRequest) {
		// FastAPI redirects a path whose slash spelling is not registered even
		// when the eventual method is unsupported (the redirected request then
		// receives its normal 405).  Preserve that behavior only when the slash
		// form is not another owned path.  A catch-all generic files route can
		// overlap an action route, and must not steal an unsupported POST into a
		// misleading redirect.
		if routeForPathIn(table, r.URL.Path) || !routeForPathIn(table, canonical) {
			return false
		}
	}
	if !routeForPathIn(table, canonical) {
		return false
	}
	target := *r.URL
	target.Path = canonical
	// RawPath can otherwise preserve the slash and make net/http emit a
	// non-canonical Location for escaped path segments.
	target.RawPath = ""
	http.Redirect(w, r, target.String(), http.StatusTemporaryRedirect)
	return true
}

func cloneURL(value *url.URL) *url.URL {
	if value == nil {
		return &url.URL{}
	}
	copy := *value
	return &copy
}

func goHandlerIn(table []route, r *http.Request) http.Handler {
	for _, candidate := range table {
		if !routeServesRequest(candidate, r) {
			continue
		}
		values, ok := matchRoute(candidate, r.URL.Path)
		if !ok {
			continue
		}
		for _, method := range candidate.methods {
			if method == r.Method {
				if candidate.handler == nil {
					return nil
				}
				for name, value := range values {
					r.SetPathValue(name, value)
				}
				accesslog.SetRoute(r.Context(), candidate.path)
				return candidate.handler
			}
		}
	}
	return nil
}

// routeMatches excludes collection names from the generic detail route.
// Console has its own explicit Go route; import remains on Python.
func routeMatches(candidate route, path string) bool {
	_, ok := matchRoute(candidate, path)
	return ok
}

func matchRoute(candidate route, path string) (map[string]string, bool) {
	values, ok := routeMatch(candidate.path, path)
	if !ok || !routeMatchesValues(candidate, values) {
		return nil, false
	}
	if excludedPrefixMatches(candidate, path, values) {
		return nil, false
	}
	if strings.HasSuffix(path, "/") && !candidate.acceptTrailingSlash && !routeHasFinalCatchAll(candidate.path) {
		return nil, false
	}
	return values, true
}

func routeHasFinalCatchAll(pattern string) bool {
	parts := splitPath(pattern)
	if len(parts) == 0 {
		return false
	}
	last := parts[len(parts)-1]
	return strings.HasPrefix(last, "{") && strings.HasSuffix(last, "...}")
}

func routeMatchesValues(candidate route, values map[string]string) bool {
	for name, excluded := range candidate.excludedValues {
		if _, blocked := excluded[values[name]]; blocked {
			return false
		}
	}
	return true
}

// excludedPrefixMatches reports whether the request path belongs to a prefix the
// candidate must not serve. It inspects the request path rather than a captured
// value because a prefix exclusion is about the shape of the URL, not about one
// dynamic segment.
//
// The captured value is checked as well: for a final path converter an empty
// first segment lands inside the value, so `//api/sessions` yields
// spa_path="/api/sessions" and a prefix test on the URL alone would miss it.
func excludedPrefixMatches(candidate route, path string, values map[string]string) bool {
	for _, prefix := range candidate.excludedPrefixes {
		if path == prefix || strings.HasPrefix(path, prefix+"/") {
			return true
		}
		for _, value := range values {
			if value == prefix || strings.HasPrefix(value, prefix+"/") {
				return true
			}
		}
	}
	return false
}

// isInternalPath covers whole segments, not similarly named public paths.
func isInternalPath(path string) bool {
	return path == "/api/internal" || strings.HasPrefix(path, "/api/internal/") ||
		path == "/internal" || strings.HasPrefix(path, "/internal/")
}

func router(fallback *httputil.ReverseProxy) http.Handler {
	return routerWithRoutes(routes, fallback)
}

// routerWithRoutes builds a handler against an immutable route snapshot. Run
// creates one snapshot per process so handler wiring and feature filters do
// not mutate the package-global route declarations (which are also used by
// route generation and tests).
func routerWithRoutes(table []route, fallback *httputil.ReverseProxy) http.Handler {
	return routerWithRoutesPolicy(table, fallback, false)
}

// routerWithRoutesPolicy adds process-wide routing policy around a route
// snapshot.  Public-sharing routes are removed from the active snapshot when
// the feature is disabled, but a development fallback may still point at an
// older Python process that exposes those routes.  Keep the disabled decision
// at the gateway boundary so an upstream cannot re-enable a feature by
// accident during a rolling or local mixed-version run.
func routerWithRoutesPolicy(table []route, fallback *httputil.ReverseProxy, publicSharingDisabled bool) http.Handler {
	return routerWithSessionAdmission(table, fallback, publicSharingDisabled)
}

// gatewayListenerHandler is also the packaged topology's only Go listener.
// Private operations share its existing /api/internal control-plane boundary.
func gatewayListenerHandler(internal, public http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/internal/plugin-config/state" || strings.HasPrefix(r.URL.Path, "/api/internal/session-mcp/") || strings.HasPrefix(r.URL.Path, "/api/internal/runner/") {
			internal.ServeHTTP(w, r)
			return
		}
		public.ServeHTTP(w, r)
	})
}

func loopbackMCPHandler(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host, _, err := net.SplitHostPort(r.RemoteAddr)
		ip := net.ParseIP(host)
		if err != nil || ip == nil || !ip.IsLoopback() {
			http.NotFound(w, r)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func routerWithSessionAdmission(table []route, fallback *httputil.ReverseProxy, publicSharingDisabled bool) http.Handler {
	budgets := admission.New()
	local := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if publicSharingDisabled && isPublicSharingPath(r.URL.Path) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(notFound{Error: "route not found"})
			return
		}
		// Internal bridges are private to the container network.
		// nginx hides it from external clients, but the development gateway can
		// be reached directly; never let its Python fallback expose that route.
		if isInternalPath(r.URL.Path) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(notFound{Error: "route not found"})
			return
		}
		if redirectTrailingSlashIn(table, w, r) {
			return
		}
		if fallback != nil && !ownsRouteIn(table, r) {
			serveUpstream(fallback, w, r)
			return
		}
		if handler := goHandlerIn(table, r); handler != nil {
			budgets.Handler(handler).ServeHTTP(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusNotFound)
		_ = json.NewEncoder(w).Encode(notFound{Error: "route not found"})
	})
	var routed http.Handler = local
	limited := budgets.Handler(routed)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, sessionRoute := sessionIDForRouting(r.URL.Path)
		if admission.IsAgentTransport(r) || (sessionRoute && r.Method != http.MethodOptions) {
			// Hold the shared budget through session fallback responses and agent
			// streams. Native Go handlers reuse this same admission context.
			limited.ServeHTTP(w, r)
			return
		}
		routed.ServeHTTP(w, r)
	})
}

func gatewayCORS(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth.ApplyCORS(w, r)
		next.ServeHTTP(w, r)
	})
}

// stripUpstreamCORS removes response fields that are owned by the outer Go
// gateway. ReverseProxy copies upstream headers with Add, so retaining the
// owner's CORS fields would emit multiple origins/credentials values after a
// cross-instance hop. Other Vary tokens and preflight capability headers stay
// intact for the client.
func stripUpstreamCORS(response *http.Response) error {
	if response == nil {
		return nil
	}
	response.Header.Del("Access-Control-Allow-Origin")
	response.Header.Del("Access-Control-Allow-Credentials")
	vary := response.Header.Values("Vary")
	if len(vary) == 0 {
		return nil
	}
	response.Header.Del("Vary")
	for _, value := range vary {
		kept := make([]string, 0, 1)
		for _, token := range strings.Split(value, ",") {
			token = strings.TrimSpace(token)
			if token == "" || strings.EqualFold(token, "Origin") {
				continue
			}
			kept = append(kept, token)
		}
		if len(kept) > 0 {
			response.Header.Add("Vary", strings.Join(kept, ", "))
		}
	}
	return nil
}

func newCORSStrippingReverseProxy(target *url.URL) *httputil.ReverseProxy {
	proxy := httputil.NewSingleHostReverseProxy(target)
	proxy.ModifyResponse = stripUpstreamCORS
	return proxy
}

func isPublicSharingPath(path string) bool {
	for _, candidate := range routes {
		if candidate.publicSharing {
			if _, ok := routeMatch(candidate.path, path); ok {
				return true
			}
		}
	}
	return false
}

func cloneRoutes(source []route) []route {
	cloned := make([]route, len(source))
	for i, candidate := range source {
		cloned[i] = candidate
		cloned[i].methods = append([]string(nil), candidate.methods...)
		cloned[i].nginxMethods = append([]string(nil), candidate.nginxMethods...)
		if candidate.excludedValues != nil {
			cloned[i].excludedValues = make(map[string]map[string]struct{}, len(candidate.excludedValues))
			for name, values := range candidate.excludedValues {
				copyValues := make(map[string]struct{}, len(values))
				for value := range values {
					copyValues[value] = struct{}{}
				}
				cloned[i].excludedValues[name] = copyValues
			}
		}
	}
	return cloned
}

func Run(args []string) error {
	fs := flag.NewFlagSet("ba serve", flag.ContinueOnError)
	listen := fs.String("listen", "127.0.0.1:18021", "listen address")
	internalListen := fs.String("internal-listen", "", "optional loopback MCP bridge address")
	fallbackURL := fs.String("dev-fallback", "", "development-only upstream URL")
	runnerMetricsURL := fs.String("runner-metrics-url", "", "optional comma-separated internal runner /metrics URLs")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *listen == "" {
		return errors.New("--listen must not be empty")
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM, syscall.SIGQUIT)
	defer stop()
	configuration, err := config.Load()
	if err != nil {
		return fmt.Errorf("load configuration: %w", err)
	}
	database, err := db.Open(ctx, db.Options{Workspace: configuration.Workspace, DatabaseURL: configuration.DatabaseURL})
	if err != nil {
		return fmt.Errorf("open database %s: %w", db.RedactURL(configuration.DatabaseURL), err)
	}
	defer database.Close()
	// Every Go-served route takes a connection from this pool, so its counters
	// are the cheapest evidence available when the gateway fails as a whole.
	// Published under the same name diag.WatchDBPool uses in the container log,
	// so a log line and a Prometheus series can be lined up on the same clock.
	go diag.WatchDBPool(ctx, database, "sessions")
	go metrics.WatchDBPool(ctx, database, "sessions")
	pythonPort := os.Getenv("BLADE_AGENT_INTERNAL_PORT")
	if pythonPort == "" {
		pythonPort = "18020"
	}
	// The metrics merge reads Python's exposition over the same loopback address
	// every other Python-bound request uses. Built from the port rather than
	// from the fallback URL: a development fallback may carry a path prefix,
	// which would turn the scrape into a request for a prefixed /metrics path
	// that Python does not serve.
	//
	// Every worker is scraped, not just the first. Each Python process owns its
	// own registry, so a multi-worker deployment that only queried
	// internalPort would silently report a fraction of its traffic.
	pythonMetricsURLs := metrics.WorkerMetricsURLs("127.0.0.1", pythonPort, metrics.PythonWorkerCount())
	for _, url := range strings.Split(*runnerMetricsURL, ",") {
		if url = strings.TrimSpace(url); url != "" {
			pythonMetricsURLs = append(pythonMetricsURLs, url)
		}
	}
	// In local development the fallback may point at a non-default Python
	// address.  Authentication must be delegated to that same upstream;
	// otherwise a request can be proxied to one process while its identity is
	// checked against another.
	fallback, authBaseURL, err := fallbackTarget(*fallbackURL, pythonPort)
	if err != nil {
		return err
	}
	authClient, err := auth.NewClient(authBaseURL, nil, 0)
	if err != nil {
		return fmt.Errorf("configure auth delegation: %w", err)
	}
	sessionHandler := NewSessionHandler(database, authClient, configuration.Workspace)
	var sessionListHandler http.Handler = sessionHandler
	if strings.TrimSpace(os.Getenv("BLADE_EXAMPLE_SESSION_PATHS")) != "" {
		sessionHandler.SetExampleImporter(newExampleImporter(database, configuration.Workspace, authBaseURL, strings.HasPrefix(configuration.DatabaseURL, "postgres")))
	}

	driver := sessions.SQLite
	if strings.HasPrefix(configuration.DatabaseURL, "postgres") {
		driver = sessions.PostgreSQL
	}
	// Identity resolution happens here, in one place, because every middleware
	// and handler already goes through authClient. See useLocalAuthChain.
	//
	// oauthEndpoint stays empty when the switch is reverted: routes that act on
	// the caller's behalf against blade-oauth then have no credential either,
	// and answer 502 instead of calling an unknown host.
	var oauthEndpoint string
	// oauthConfig stays zero when the switch is reverted. The only thing read
	// from it below is the platform cookie family, and the SDK accessors then
	// return their documented defaults — which strips more than a deployment's
	// custom names would, never less.
	var oauthConfig bladeauth.Config
	var consoleAuth consoleIdentity
	var socketAuth socketiogateway.Authenticate
	var socketBusinessLicense func(context.Context, socketiogateway.Identity) error
	if useLocalAuthChain {
		chain, oauth, closeChain, chainErr := buildLocalAuthChain(ctx, configuration.RepoRoot, database, driver)
		if chainErr != nil {
			return chainErr
		}
		defer closeChain()
		authClient.UseIdentityResolver(chain)
		socketBusinessLicense = func(ctx context.Context, identity socketiogateway.Identity) error {
			token := identity.Token
			if sessioncap.SessionID(identity.UserID) != "" {
				token = ""
			}
			return chain.licenseError(ctx, token)
		}

		consoleAuth = chain.consoleIdentity
		socketAuth = func(ctx context.Context, request *http.Request) (socketiogateway.Identity, error) {
			id, credential, claims, err := chain.resolveVerified(ctx, request, false)
			if err != nil {
				return socketiogateway.Identity{}, err
			}
			identity := identityFromClaims(claims)
			return socketiogateway.Identity{UserID: id, Username: identity.Username, Name: claims.Name, Token: credential.Token}, nil
		}
		oauthEndpoint = oauth.OAuth.InternalEndpoint
		oauthConfig = oauth
	}
	nodeID := sandboxports.ResolveHostID()
	sandboxTelemetry, telemetryErr := sandboxmetrics.NewBSS(nodeID)
	var consoleSampler sessionconsole.Sampler
	if telemetryErr == nil {
		consoleSampler = sandboxTelemetry
		defer sandboxTelemetry.Close()
	} else {
		log.Printf("session console BSS telemetry unavailable: %v", telemetryErr)
	}
	consoleService, consoleErr := sessionconsole.New(database, configuration.Workspace, nodeID, consoleSampler)
	if consoleErr == nil {
		consoleCtx, cancelConsole := context.WithCancel(ctx)
		go consoleService.Run(consoleCtx)
		defer func() { cancelConsole(); consoleService.Wait() }()
	} else {
		log.Printf("session console unavailable: %v", consoleErr)
	}
	consoleHandler := &sessionConsoleHandler{service: consoleService, database: database, identity: consoleAuth}
	pluginConfigStore, pluginConfigErr := pluginconfig.New(ctx, database, pluginconfig.SecretsDir, pluginconfig.ControlDir)
	if pluginConfigErr != nil {
		log.Printf("plugin config unavailable: %v", pluginConfigErr)
	}
	pluginConfigHTTP := &pluginConfigHandler{store: pluginConfigStore, database: database, identity: consoleAuth, admin: consoleHandler, python: authBaseURL, failure: pluginConfigErr}
	if oauthEndpoint != "" && !oauthConfig.OAuth.Mock {
		organizationClient := bladeauth.NewSessionClient(oauthEndpoint)
		pluginConfigHTTP.organization = func(ctx context.Context, r *http.Request) (string, error) {
			ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
			defer cancel()
			credential := auth.SelectCredential(r, oauthConfig.Cookie.CookieName(), false)
			profile, err := organizationClient.Me(ctx, credential.Token)
			if err != nil {
				return "", err
			}
			return profile.OrgID, nil
		}
	}

	serviceKey, err := serviceauth.LoadOrCreate(configuration.Workspace)
	if err != nil {
		return fmt.Errorf("runner service key: %w", err)
	}
	redisURL := os.Getenv("BLADE_RUNNER_REDIS_URL")
	if redisURL == "" {
		return errors.New("BLADE_RUNNER_REDIS_URL is required")
	}
	redisOptions, err := redis.ParseURL(redisURL)
	if err != nil {
		return errors.New("invalid runner Redis configuration")
	}
	appTools := apprpc.New(ctx, redisOptions, func(ctx context.Context, r *http.Request) (string, error) {
		if consoleAuth == nil {
			return "", errors.New("application authentication unavailable")
		}
		user, _, err := consoleAuth(ctx, r)
		return user, err
	})
	defer appTools.Close()
	pluginStore := &sessionmcp.Store{DB: database, Postgres: driver == sessions.PostgreSQL, Workspace: configuration.Workspace, Config: pluginConfigurationProvider{store: pluginConfigStore}}
	hostGateway := newPluginHostGateway(pluginStore, pluginConfigStore)
	pluginStore.Hosted = hostGateway.admission
	pluginConfigHTTP.host = hostGateway
	socketWorkers := metrics.WorkerMetricsURLs("127.0.0.1", pythonPort, metrics.PythonWorkerCount())[:metrics.PythonWorkerCount()]
	for i, worker := range socketWorkers {
		socketWorkers[i] = strings.TrimSuffix(worker, "/metrics")
	}
	if *fallbackURL != "" && len(socketWorkers) == 1 {
		socketWorkers[0] = authBaseURL
	}
	runnerQuery, err := serverapi.NewPool(socketWorkers, serviceKey)
	if err != nil {
		return fmt.Errorf("runner finalization query: %w", err)
	}
	pluginDispatcher := sessionmcp.NewDispatcher(pluginStore, appToolConnector(appTools, hostGateway.connector(pluginConnector(serviceKey, database, driver == sessions.PostgreSQL, runnerQuery))))
	defer pluginDispatcher.Close()
	pluginHTTP := &pluginDispatchHandler{DB: database, Postgres: driver == sessions.PostgreSQL, Dispatcher: pluginDispatcher, Store: pluginStore, Identity: consoleAuth, Notify: hostGateway.notify}
	pluginInternal := &pluginDispatchHandler{DB: database, Postgres: driver == sessions.PostgreSQL, Dispatcher: pluginDispatcher, Store: pluginStore, Notify: hostGateway.notify}
	extraInfoHandler := NewSessionExtraInfoHandler(database, driver, authClient)
	// User settings share the gateway's database handle; the store only reads
	// and writes existing tables (#2201 forbids migrations on the Go side).
	userSettingsStore := userprefs.NewStore(database, driver == sessions.PostgreSQL)
	preferenceHandlers := NewUserPreferenceHandlers(userSettingsStore, authClient)
	envHandlers := NewUserEnvHandlers(userSettingsStore, authClient)
	boardTaskSummaryHandler := NewBoardTaskSummaryHandler(
		agentboard.NewStore(database, driver == sessions.PostgreSQL), authClient)
	userConfigHandler := NewUserConfigHandler(authClient, oauthEndpoint)
	var publicConfigAssets publicConfigAssetClient
	if useLocalAuthChain && !oauthConfig.OAuth.Mock {
		publicConfigAssets = bladeauth.NewAssetClient(oauthConfig.OAuth, nil)
	}
	publicConfigHandler := NewPublicConfigHandler(publicConfigAssets)
	sessionReader := sessions.NewReader(database, driver)
	portProxy := NewSandboxPortProxy(
		authClient, database, sessionReader,
		sandboxports.NewStore(database, driver == sessions.PostgreSQL), oauthConfig)
	versionResolver, err := newSessionVersionPathResolver(sessionReader, configuration.Workspace)
	if err != nil {
		return fmt.Errorf("configure history version resolver: %w", err)
	}
	// All host-side persistent paths must use the same OAuth-subject to Blade
	// OS user-id mapping as history runtime metadata.  Install it once on the
	// shared reader so search/indexing and HTTP file/export callbacks cannot
	// accidentally join /opt/box/files/users with the authentication id.
	sessionReader.SetUserIDResolver(versionResolver.ResolveUserID, versionResolver.usesBladeOS())
	projector, err := NewBuilderProjectorFactory(func() *projections.ProjectionBuilder {
		return projections.NewBuilder(projections.BuilderOptions{
			DisplayNameResolver: projections.DefaultToolDisplayName,
		})
	})
	if err != nil {
		return fmt.Errorf("configure history projection: %w", err)
	}
	fileHistoryLoader := NewFileHistoryLoader(configuration.Workspace).
		WithVersionPathResolver(versionResolver.Resolve).
		WithSessionIndex(sessionReader)
	historyHandler, err := NewHistoryHandler(fileHistoryLoader, projector)
	if err != nil {
		return fmt.Errorf("configure history handler: %w", err)
	}
	historyHandler.WithReadableSessionAuth(authClient, database)
	workspaceOptions := WorkspaceFileOptions{Root: configuration.Workspace, Auth: authClient, Database: database,
		CheckWorkspaceVersion: fileHistoryLoader.WorkspaceVersion,
		SessionWorkspace: func(ctx context.Context, id string) (string, error) {
			return resolveSessionWorkspacePathWithResolver(
				ctx, configuration.Workspace, sessionReader, id,
				versionResolver.ResolveUserID, versionResolver.usesBladeOS(),
			)
		},
		OwnedTrustedSessionWorkspace: func(ctx context.Context, id string) (*workspace.PinnedRoot, error) {
			path, resolveErr := resolveSessionWorkspacePathWithResolver(
				ctx, configuration.Workspace, sessionReader, id,
				versionResolver.ResolveUserID, versionResolver.usesBladeOS(),
			)
			if resolveErr != nil {
				return nil, resolveErr
			}
			return workspace.OpenTrustedRoot(path)
		},
		UserHome: func(ctx context.Context, _ string, id string) (string, error) {
			s, err := sessionReader.Get(ctx, id)
			if err != nil || s == nil {
				return "", workspace.ErrSessionMissing
			}
			if !versionResolver.usesBladeOS() {
				// Local deployments intentionally leave the persistent user home
				// unregistered. Keep /root scoped to this session's fallback
				// directory instead of exposing workspace/users/<owner>, which also
				// contains sibling sessions.
				mapped, resolveErr := resolveSessionWorkspacePathWithResolver(
					ctx, configuration.Workspace, sessionReader, id,
					versionResolver.ResolveUserID, false,
				)
				if resolveErr != nil {
					return "", fmt.Errorf("%w: resolve session-local home: %v", workspace.ErrUserHomeMissing, resolveErr)
				}
				if strings.TrimSpace(mapped) == "" {
					return "", workspace.ErrUserHomeMissing
				}
				return filepath.Join(mapped, ".root"), nil
			}
			mapped, ok, resolveErr := sessions.ResolveSessionUserHomeWithResolver(
				ctx, configuration.Workspace, *s, versionResolver.ResolveUserID, true,
			)
			if resolveErr != nil {
				return "", fmt.Errorf("%w: resolve session user home: %v", workspace.ErrUserHomeMissing, resolveErr)
			}
			if !ok {
				return "", workspace.ErrUserHomeMissing
			}
			return mapped, nil
		},
		// SyncResourceIndex intentionally remains unset in the production
		// resolver. Its current implementation uses ordinary pathname I/O;
		// wiring it here would reintroduce a symlink/TOCTOU boundary into an
		// otherwise descriptor-pinned mutation. A future implementation may
		// opt in once it accepts the mutation's pinned root descriptor.
	}
	// Workspace handlers perform their session ACL before invoking this
	// classifier.  The stage-1 cut-over has no daemon RPC adapter yet, so a
	// daemon/native runtime is classified explicitly and the handler returns a
	// bounded 501; it must never be interpreted as a local filesystem path.
	var bssClient bsspb.FileServiceClient
	var bssToken string
	target := strings.TrimSpace(os.Getenv("BLADE_SERVICE_SANDBOX_URL"))
	bssToken = strings.TrimSpace(os.Getenv("BLADE_SANDBOX_SERVICE_TOKEN"))
	if target == "" || bssToken == "" {
		return fmt.Errorf("BSS file routes require BLADE_SERVICE_SANDBOX_URL and BLADE_SANDBOX_SERVICE_TOKEN")
	}
	connection, dialErr := grpc.NewClient(target, grpc.WithTransportCredentials(insecure.NewCredentials()))
	if dialErr != nil {
		return fmt.Errorf("configure BSS file client: %w", dialErr)
	}
	bssClient = bsspb.NewFileServiceClient(connection)
	bssLifecycle := bsspb.NewLifecycleServiceClient(connection)
	workspaceOptions.DaemonSession = func(ctx context.Context, id, ownerID string) (DaemonFileDelegate, bool, error) {
		runtime, err := sessionReader.GetRuntime(ctx, id)
		if err != nil {
			return nil, false, ErrDaemonLookupUnavailable
		}
		if runtime != nil && daemonBackedRuntime(runtime.RuntimeType) {
			return nil, true, nil
		}
		if bssClient != nil {
			sandboxUserID, identityErr := resolveBSSSandboxUserID(ctx, database, driver == sessions.PostgreSQL, ownerID)
			if identityErr != nil {
				return nil, true, identityErr
			}
			viewerID, _ := auth.UserIDFromContext(ctx)
			delegate, delegateErr := newBSSWorkspaceFiles(ctx, sessionReader, bssClient, bssLifecycle, bssToken, id, ownerID, sandboxUserID, viewerID)
			if delegateErr == nil {
				delegate.prepareAssets = func(ctx context.Context) error {
					return runnerQuery.PublishSandboxAssets(ctx, serverapi.Lookup{SessionID: id, UserID: ownerID})
				}
			}
			return delegate, true, delegateErr
		}
		return nil, true, fmt.Errorf("BSS file delegate is unavailable")
	}
	workspaceRead := NewWorkspaceFileHandlers(workspaceOptions)
	workspaceWrite := NewWorkspaceWriteHandlers(workspaceOptions)
	fileOrigin := strings.TrimRight(os.Getenv("BLADE_SERVICE_AGENT_URL"), "/")
	if fileOrigin == "" {
		// The production Go listener is container-local; plugins reach nginx.
		publicPort := strings.TrimSpace(os.Getenv("BLADE_AGENT_PORT"))
		if publicPort == "" {
			publicPort = "8020"
		}
		fileOrigin = "http://host.docker.internal:" + publicPort
	}
	pluginFiles := &pluginFileService{Origin: fileOrigin, Resolve: func(ctx context.Context, id string) (*workspace.PinnedRoot, error) {
		mapped, err := workspaceOptions.SessionWorkspace(ctx, id)
		if err != nil {
			return nil, err
		}
		for _, anchor := range []string{configuration.Workspace, "/opt/box/files"} {
			relative, relErr := filepath.Rel(anchor, mapped)
			if relErr == nil && relative != ".." && !strings.HasPrefix(relative, ".."+string(filepath.Separator)) && !filepath.IsAbs(relative) {
				return workspace.OpenRootUnder(anchor, mapped)
			}
		}
		return nil, workspace.ErrOutsideRoot
	}}
	pluginDispatcher.Files = pluginFiles
	if !versionResolver.usesBladeOS() {
		// Local deployments intentionally have no persistent Blade OS home. Make
		// both handlers use the descriptor-pinned session-local .root fallback;
		// pinSessionLocalRoot materializes it safely when needed.
		allowSessionLocalRoot := func(context.Context) bool { return false }
		workspaceRead.Resolver.AllowUserHome = allowSessionLocalRoot
		workspaceWrite.Resolver.AllowUserHome = allowSessionLocalRoot
	}
	topicSessionFiles := workspaceRead.Resolver
	if versionResolver.usesBladeOS() {
		// Topic submit establishes exact session ownership itself. Preserve
		// the local deployment's explicit false policy/.root fallback below.
		topicSessionFiles.AllowUserHome = func(context.Context) bool { return true }
	}
	topicAssetHandler := (&TopicAssetHandlers{
		Store: topicassets.NewStore(database, driver == sessions.PostgreSQL, configuration.Workspace),
		Auth:  authClient, SessionFiles: topicSessionFiles,
		CheckWorkspaceVersion: fileHistoryLoader.WorkspaceVersion,
	}).Handler()
	checkpointHandler, err := NewCheckpointHandler(NewFileCheckpointLoader(configuration.Workspace))
	if err != nil {
		return fmt.Errorf("configure checkpoint handler: %w", err)
	}
	exportHandler := NewExportShareHandler(ExportShareOptions{Database: database, Auth: authClient, Reader: sessionReader,
		CheckWorkspaceVersion: fileHistoryLoader.WorkspaceVersion,
		ResolveSource: func(ctx context.Context, id string) (ExportSource, error) {
			if validSessionID(id) == "" {
				return ExportSource{}, errors.New("invalid session id")
			}
			s, err := sessionReader.Get(ctx, id)
			if err != nil || s == nil {
				return ExportSource{}, errors.New("session not found")
			}
			workspaceRoot, resolveErr := resolveSessionWorkspacePathWithResolver(
				ctx, configuration.Workspace, sessionReader, id,
				versionResolver.ResolveUserID, versionResolver.usesBladeOS(),
			)
			if resolveErr != nil {
				switch {
				case errors.Is(resolveErr, workspace.ErrUserHomeMissing):
					return ExportSource{}, workspace.ErrUserHomeMissing
				case errors.Is(resolveErr, ErrDaemonLookupUnavailable):
					return ExportSource{}, ErrDaemonLookupUnavailable
				case errors.Is(resolveErr, workspace.ErrSessionMissing):
					return ExportSource{}, workspace.ErrSessionMissing
				default:
					return ExportSource{}, errors.New("session workspace is unavailable")
				}
			}
			// Export walks the root by pathname and rejects a symlink root. Pin
			// the authoritative configured workspace first, then pass its
			// canonical target to the archive walker just as Python's
			// Path.resolve() did.
			workspacePin, pinErr := workspace.OpenTrustedRoot(workspaceRoot)
			if pinErr != nil {
				return ExportSource{}, errors.New("session workspace is unavailable")
			}
			workspaceRoot = workspacePin.Path()
			_ = workspacePin.Close()
			metadataRoot := filepath.Join(configuration.Workspace, id, ".blade")
			isProjectSession, reqErr := sessionReader.IsProjectSession(ctx, id)
			if reqErr != nil {
				return ExportSource{}, fmt.Errorf("%w: %v", errExportProjectLookupUnavailable, reqErr)
			}
			// Python only makes a project export strict when the session has a
			// solution identity (legacy solution_id values are normalized to an
			// identity by SessionIndex).  Older project rows can legitimately
			// lack both fields; treating their optional snapshot as required
			// would turn an otherwise valid export into a misleading 400.
			requireSnapshot := isProjectSession && sessionHasSolutionIdentity(*s)
			skillSnapshot, homeErr := resolveSessionSkillSnapshot(
				ctx, configuration.Workspace, id, *s, versionResolver,
			)
			if homeErr != nil {
				return ExportSource{}, homeErr
			}
			return ExportSource{Workspace: workspaceRoot, Metadata: metadataRoot, SkillSnapshot: skillSnapshot, RequireSkillSnapshot: requireSnapshot}, nil
		},
		LoadSharedTurns: func(ctx context.Context, id string) (any, error) {
			snapshot, err := fileHistoryLoader.LoadRoot(ctx, id)
			if err != nil {
				return nil, err
			}
			entries, err := branchEntries(snapshot.Entries, snapshot.ActiveBranch)
			if err != nil {
				return nil, err
			}
			entries = append(entries, snapshot.Annotations...)
			mapped, err := entriesToMaps(entries)
			if err != nil {
				return nil, err
			}
			return redactSharedContext(mapped)
		},
	})
	activeRoutes := cloneRoutes(routes)
	frontendHandler := NewFrontendHandler(configuration.FrontendDist)
	publicSharingEnabled := strings.ToLower(os.Getenv("BLADE_PUBLIC_SHARING")) == "true"
	if !publicSharingEnabled {
		activeRoutes = filterPublicSharingRoutes(activeRoutes)
	}
	for i := range activeRoutes {
		switch activeRoutes[i].path {
		case "/api/sandbox/execute":
			activeRoutes[i].handler = auth.RequireAuthenticated(authClient, SandboxExecuteHandler(func(ctx context.Context, user string) (string, error) {
				return resolveBSSSandboxUserID(ctx, database, driver == sessions.PostgreSQL, user)
			}, execution.ExecuteSandboxScript))
		case "/api/app-tools/connect":
			activeRoutes[i].handler = appTools
		case "/api/plugins/catalog":
			activeRoutes[i].handler = http.HandlerFunc(pluginConfigHTTP.catalog)
		case pluginConfigPath, pluginConfigPreparePath, pluginHostPath:
			activeRoutes[i].handler = pluginConfigHTTP
		case topicAssetsPath, topicAssetFilePath, topicAssetUploadPath, topicAssetFoldersPath, topicAgentFilesPath, topicAgentContentPath, topicAgentSubmitPath:
			activeRoutes[i].handler = topicAssetHandler
		case pluginFilesPath:
			activeRoutes[i].handler = pluginFiles
		case pluginToolsPath, "/api/plugin-mentions/{operation}":
			activeRoutes[i].handler = pluginHTTP
		case "/api/sessions/console", "/api/sessions/console/sandboxes", "/api/sessions/console/users", "/api/sessions/console/snapshot", "/api/sessions/console/{console_id}/series":
			activeRoutes[i].handler = consoleHandler
		case extraInfoByTaskPath, extraInfoPostPath, extraInfoGetPath:
			activeRoutes[i].handler = extraInfoHandler
		case "/api/sessions/{session_id}/messages":
			activeRoutes[i].handler = historyHandler.MessagesHandler()
		case "/api/sessions/{session_id}/turn-index":
			activeRoutes[i].handler = historyHandler.TurnIndexHandler()
		case "/api/sessions/{session_id}/turn-commands":
			activeRoutes[i].handler = historyHandler.TurnCommandsHandler()
		case "/api/sessions/{session_id}/turns":
			activeRoutes[i].handler = historyHandler.TurnsHandler()
		case "/api/sessions/{session_id}/media/{asset_id}":
			activeRoutes[i].handler = historyHandler.ImagesHandler(configuration.Workspace)
		case "/api/sessions/{session_id}/history":
			activeRoutes[i].handler = historyHandler.HistoryHandler()
		case "/api/search":
			activeRoutes[i].handler = NewSearchHandlerWithReader(sessionReader, authClient, configuration.Workspace)
		case sessionListPath:
			activeRoutes[i].handler = sessionListHandler
		case sessionDetailPath:
			activeRoutes[i].handler = sessionHandler
		case "/api/sessions/{session_id}/ls", "/api/sessions/{session_id}/ls/{workspace_path...}":
			activeRoutes[i].handler = workspaceRead.ListDirHandler()
		case "/api/sessions/{session_id}/files/{file_path...}":
			switch activeRoutes[i].methods[0] {
			case http.MethodGet:
				activeRoutes[i].handler = workspaceRead.ReadFileHandler()
			case http.MethodPut:
				activeRoutes[i].handler = workspaceWrite.WriteFileHandler()
			case http.MethodDelete:
				activeRoutes[i].handler = workspaceWrite.DeleteHandler()
			}
		case "/api/sessions/{session_id}/files/{file_path...}/rename":
			activeRoutes[i].handler = workspaceWrite.RenameHandler()
		case "/api/sessions/{session_id}/files/{file_path...}/copy":
			activeRoutes[i].handler = workspaceWrite.CopyHandler()
		case "/api/sessions/{session_id}/serve/{file_path...}":
			activeRoutes[i].handler = workspaceRead.ServeFileHandler()
		case "/api/sessions/{session_id}/download-dir/{workspace_path...}":
			activeRoutes[i].handler = workspaceRead.DownloadDirHandler()
		case "/api/sessions/{session_id}/upload", "/api/sessions/{session_id}/upload/{workspace_path...}":
			activeRoutes[i].handler = workspaceWrite.UploadHandler()
		case "/api/sessions/{session_id}/share-file":
			activeRoutes[i].handler = workspaceWrite.ShareHandler()
		case "/api/sessions/{session_id}/checkpoints":
			// Checkpoints are derived from the server-local history log. They do
			// not require a daemon workspace RPC, so desktop/native sessions use
			// the same ownership check as local sessions.
			activeRoutes[i].handler = auth.RequireOwnedSession(
				authClient, database, http.HandlerFunc(checkpointHandler.Checkpoints),
			)
		case "/api/sessions/{session_id}/export":
			activeRoutes[i].handler = daemonAwareAfterAuth(
				http.HandlerFunc(exportHandler.export),
				sessionReader,
				func(next http.Handler) http.Handler {
					return auth.RequireReadableSessionWithQueryToken(authClient, database, next)
				},
			)
		case "/api/sessions/{session_id}/share":
			activeRoutes[i].handler = exportHandler.CreateShareHandler()
		case "/api/sessions/{session_id}/share/{token}":
			activeRoutes[i].handler = exportHandler.RevokeShareHandler()
		case "/api/share/{token}/media/{asset_id}":
			activeRoutes[i].handler = exportHandler.PublicImagesHandler(configuration.Workspace)
		case "/api/share/{token}":
			activeRoutes[i].handler = exportHandler.PublicShareHandler()
		case userPreferencesPath:
			activeRoutes[i].handler = preferenceHandlers.PreferencesHandler()
		case userPreferencePath:
			activeRoutes[i].handler = preferenceHandlers.PreferenceHandler()
		case persistentDefaultPath:
			activeRoutes[i].handler = preferenceHandlers.PersistentDefaultHandler()
		case envBucketsPath:
			activeRoutes[i].handler = envHandlers.ListHandler()
		case envBucketPath:
			activeRoutes[i].handler = envHandlers.BucketHandler()
		case SPAFallbackPath:
			// A deployment without a built index must not answer client routes at
			// all. Leaving the handler nil keeps the route unowned, so the request
			// falls through to the previous owner instead of returning a 404 for
			// every page. The entrypoint already refuses to start without a build;
			// this covers a direct `ba serve` run against a bare tree.
			if frontendHandler.Available() {
				activeRoutes[i].handler = frontendHandler
			}
		case userConfigPath:
			activeRoutes[i].handler = userConfigHandler.Handler()
		case boardTaskSummaryPath:
			activeRoutes[i].handler = boardTaskSummaryHandler.Handler()
		case publicConfigPath:
			activeRoutes[i].handler = publicConfigHandler.ConfigHandler()
		case publicConfigAssetPath:
			activeRoutes[i].handler = publicConfigHandler.AssetHandler()
		case sandboxPortProxyPath, sandboxPortProxyDeepPath:
			activeRoutes[i].handler = portProxy.Handler()
		case "/metrics":
			// The gateway is the deployment's only scrape target: this handler
			// renders the Go registry and appends the Python server's own body, so
			// Prometheus needs one job and never has to discover the uvicorn port.
			activeRoutes[i].handler = metrics.Handler(pythonMetricsURLs...)
		}
	}

	// Anonymous whole-site page views. A failure to open the statistics file is
	// reported and degraded to a 503 on that one endpoint: it must never stop the
	// gateway from serving sessions. Close runs after the HTTP server stopped
	// accepting requests, so the last batch is drained and committed first.
	visitsService, visitsErr := visits.Open(visits.Options{Workspace: configuration.Workspace})
	if visitsErr != nil {
		log.Printf("site visits are disabled: %v", visitsErr)
	} else {
		defer visitsService.Close()
	}

	socketGateway, err := socketiogateway.New(ctx, redisOptions, socketWorkers, serviceKey, socketAuth, socketRoomMembers(database))
	if err != nil {
		return fmt.Errorf("socket gateway: %w", err)
	}

	for i := range activeRoutes {
		if activeRoutes[i].path == "/socket.io" || activeRoutes[i].path == "/socket.io/" {
			activeRoutes[i].handler = socketGateway.Handler()
		}
	}
	retainedWorker := authBaseURL
	if metrics.PythonWorkerCount() > 1 {
		retainedWorker = strings.TrimSuffix(pythonMetricsURLs[metrics.PythonWorkerCount()], "/metrics")
	}
	runnerQueue := runner.NewRedisClient(*redisOptions)
	defer runnerQueue.Client.Close()
	defer socketGateway.Close()
	runnerWrites := runner.HistoryWrites{Workspace: configuration.Workspace, Queue: runnerQueue}
	timingSlots := make(chan struct{}, 128)
	socketGateway.ConfigureSession(func(id string) runnerstream.Source {
		return &runnerStreamSource{reader: RunnerLogReader{Workspace: configuration.Workspace, SessionID: id}, db: database, postgres: driver == sessions.PostgreSQL, timing: &streamTimings{writes: runnerWrites, slots: timingSlots}}
	}, runnerStreamAccess(sessionReader), func(ctx context.Context, id string) (string, error) {
		retained, err := retainedSessionCapability(ctx, database, driver == sessions.PostgreSQL, id)
		if err != nil {
			return "", err
		}
		if retained {
			return retainedWorker, nil
		}
		return "", nil
	}, redisOptions)
	runnerConsumer := WithRunnerQueueSettlement(NewRunnerConsumer(database, configuration.Workspace, driver == sessions.PostgreSQL), socketGateway.EmitRoom)
	runnerMux := http.NewServeMux()
	runnerMux.Handle("POST /api/internal/runner/plugins/{operation}", pluginInternal)
	platformRouter, err := newRunnerPlatformRouter(activeRoutes, retainedWorker, !publicSharingEnabled)
	if err != nil {
		return err
	}
	runnerMux.Handle("POST /api/internal/runner/platform-api", platformAPIHandler(
		platformRouter, consoleAuth,
		func(r *http.Request, sessionID, userID string) bool {
			var owner sql.NullString
			err := database.QueryRowContext(r.Context(), "SELECT user_id FROM sessions WHERE id="+sqlBind(driver == sessions.PostgreSQL, 1), sessionID).Scan(&owner)
			return err == nil && owner.Valid && owner.String == userID
		}))
	runnerMux.HandleFunc("POST /api/internal/runner/plugins/publish", pluginInternal.publish)
	maintenanceQuery := retainedRunnerMaintenance{Fallback: retainedWorker, Key: serviceKey}
	RegisterRunnerHistoryHandlers(runnerMux, runnerWrites, runnerConsumer, maintenanceQuery)
	RegisterRunnerReplayHandlers(runnerMux, runnerWrites, maintenanceQuery, runnerConsumer)
	runnerFinalizer := NewRunnerFinalizerWithQuery(runnerConsumer, runnerWrites, runnerQuery)
	maintenanceDriver := RegisterRunnerMaintenanceHandlers(runnerMux, runnerConsumer, runnerWrites, runnerFinalizer)
	defer maintenanceDriver.Close()
	readRoot := func(ctx context.Context, id string) (sessions.History, error) {
		value, err := socketGateway.QuerySession(ctx, id, func(source runnerstream.Source) (any, bool, error) {
			return source.(*runnerStreamSource).RootMetadata()
		})
		if err != nil {
			return sessions.History{}, err
		}
		return value.(sessions.History), nil
	}
	control := func(ctx context.Context, sid string) (runnerControlState, error) {
		return readRunnerControlState(ctx, configuration.Workspace, readRoot, database, driver == sessions.PostgreSQL, runnerStateRequest{SessionID: sid})
	}
	queueBusiness := queueBusiness{
		store:  chatqueue.Store{DB: database, Postgres: driver == sessions.PostgreSQL},
		access: runnerStreamAccess(sessionReader), broadcast: socketGateway.EmitRoom, workspace: configuration.Workspace,
		control: control, reconcile: runnerConsumer.Consume, license: socketBusinessLicense,
		command: func(ctx context.Context, sid string, cmd runner.Command) error {
			_, err := runnerQueue.SendCommand(ctx, sid, cmd)
			return err
		},
		notify: func(ctx context.Context, sid string) error {
			return runnerQueue.Client.Publish(ctx, "runner:queue-pending", sid).Err()
		},
	}
	runtime := &chatRuntime{business: queueBusiness, queue: runnerQueue, key: serviceKey, prepare: runnerQuery.PrepareChatInput, history: readRoot}
	handlers := queueBusiness.handlers()
	for event, handler := range runtime.handlers() {
		handlers[event] = handler
	}
	socketGateway.ConfigureBusiness(handlers)
	runtime.registerInternal(runnerMux)
	dispatcher := &queueDispatcher{business: queueBusiness, history: readRoot, prepare: runnerQuery.PrepareQueueInput, queue: runnerQueue, key: serviceKey, ready: maintenanceDriver.ready}
	maintenanceDriver.dispatch = dispatcher.run
	maintenanceDriver.Start(ctx)
	registerRunnerStateHandler(runnerMux, configuration.Workspace, readRoot, database, driver == sessions.PostgreSQL)
	pythonQueries, err := registerRunnerPythonQueries(runnerMux, runnerQuery, retainedWorker)
	if err != nil {
		return err
	}
	internalMux := http.NewServeMux()
	internalMux.Handle("/internal/", runnerServiceAuth(serviceKey, pythonQueries))
	internalMux.HandleFunc("/api/internal/plugin-config/state", pluginConfigHTTP.activation)
	internalMux.Handle("/api/internal/session-mcp/", sessionmcp.DiscoveryHandler(appToolConnector(appTools, sessionmcp.HTTPConnector)))
	internalMux.Handle("/api/internal/runner/", runnerServiceAuth(serviceKey, runnerMux))
	internalHandler := loopbackMCPHandler(internalMux)
	publicHandler := accesslog.Middleware(metrics.Middleware(markBackend(gatewayCORS(
		visits.Gateway(
			visitsService,
			routerWithSessionAdmission(activeRoutes, fallback, !publicSharingEnabled),
		),
	))))
	srv := &http.Server{
		Addr: *listen,
		// visits.Gateway sits outside owner routing, admission budgets and the
		// Python fallback. The statistics endpoint is anonymous by design, and
		// routing it through the authentication chain would make a page view
		// depend on login state and on the OAuth SDK.
		//
		// metrics.Middleware wraps the whole chain, including visits and the
		// Python fallback, so every request is counted exactly once no matter
		// which layer answers it. Placing it inside the router would leave
		// forwarded requests invisible on the Go side.
		Handler:           gatewayListenerHandler(internalHandler, publicHandler),
		ReadHeaderTimeout: 10 * time.Second,
	}
	errCh := make(chan error, 3)
	hostControlSrv := &http.Server{Addr: ":18224", Handler: hostGateway, ReadHeaderTimeout: 10 * time.Second}
	go func() {
		listener, err := net.Listen("tcp4", hostControlSrv.Addr)
		if err != nil {
			log.Printf("plugin host control unavailable: %v", err)
			return
		}
		if err = hostControlSrv.Serve(listener); err != nil && err != http.ErrServerClosed {
			log.Printf("plugin host control unavailable: %v", err)
		}
	}()
	defer hostControlSrv.Close()
	go func() { errCh <- srv.ListenAndServe() }()
	var internalSrv *http.Server
	if *internalListen != "" {
		internalSrv = &http.Server{Addr: *internalListen, Handler: internalHandler, ReadHeaderTimeout: 10 * time.Second}
		go func() { errCh <- internalSrv.ListenAndServe() }()
	}
	select {
	case <-ctx.Done():
		socketGateway.Close()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if internalSrv != nil {
			_ = internalSrv.Shutdown(shutdownCtx)
		}
		return srv.Shutdown(shutdownCtx)
	case err := <-errCh:
		if internalSrv != nil {
			_ = internalSrv.Close()
		}
		_ = srv.Close()
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	}
}

// sessionHasSolutionIdentity mirrors SessionIndex's compatibility projection
// used by the Python exporter: a current serialized identity wins, while a
// legacy non-empty solution_id is still a snapshot identity after normalization.
// Empty and JSON-null values are deliberately treated as absent.
func sessionHasSolutionIdentity(session sessions.Session) bool {
	identity := strings.TrimSpace(string(session.SolutionIdentity))
	if identity != "" && identity != "null" {
		return true
	}
	return session.SolutionID != nil && strings.TrimSpace(*session.SolutionID) != ""
}

// resolveSessionSkillSnapshot returns the runtime skill snapshot used by
// session export. Local deployments keep user homes unregistered so /root can
// remain session-local; the runtime state itself still follows the same local
// <workspace>/users/<owner> layout as SessionManager. Blade OS deployments use
// the authoritative resolved home instead.
func resolveSessionSkillSnapshot(
	ctx context.Context,
	workspaceRoot, sessionID string,
	session sessions.Session,
	versionResolver *sessionVersionPathResolver,
) (string, error) {
	local := filepath.Join(workspaceRoot, sessionID, ".runtime", "skills")
	if session.UserID == nil || strings.TrimSpace(*session.UserID) == "" {
		return local, nil
	}
	if versionResolver == nil || !versionResolver.usesBladeOS() {
		return filepath.Join(
			workspaceRoot,
			"users",
			localUserHomeName(strings.TrimSpace(*session.UserID)),
			".blade",
			"runtime",
			sessionID,
			"skills",
		), nil
	}
	userHome, ok, err := sessions.ResolveSessionUserHomeWithResolver(
		ctx, workspaceRoot, session, versionResolver.ResolveUserID, true,
	)
	if err != nil {
		return "", fmt.Errorf("%w: resolve session user home: %v", workspace.ErrUserHomeMissing, err)
	}
	if !ok {
		return "", workspace.ErrUserHomeMissing
	}
	return filepath.Join(userHome, ".blade", "runtime", sessionID, "skills"), nil
}

func filterPublicSharingRoutes(all []route) []route {
	active := make([]route, 0, len(all))
	for _, candidate := range all {
		if candidate.publicSharing {
			continue
		}
		active = append(active, candidate)
	}
	return active
}

func fallbackTarget(raw, pythonPort string) (*httputil.ReverseProxy, string, error) {
	defaultURL := "http://127.0.0.1:" + pythonPort
	if raw == "" {
		return nil, defaultURL, nil
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return nil, "", fmt.Errorf("invalid --dev-fallback URL: %q", raw)
	}
	// Authentication is exposed at the Python app root, independent of any
	// path/query/fragment supplied for the reverse-proxy target.
	authBase := u.Scheme + "://" + u.Host
	return newCORSStrippingReverseProxy(u), authBase, nil
}

func GenerateRoutes(args []string) error {
	fs := flag.NewFlagSet("ba routes", flag.ContinueOnError)
	nginx := fs.Bool("nginx", false, "emit nginx route include")
	nginxMap := fs.Bool("nginx-map", false, "emit nginx http-context route maps")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *nginx == *nginxMap {
		return errors.New("exactly one of --nginx or --nginx-map is required")
	}
	if *nginxMap {
		return generateNginxMaps()
	}
	return generateNginxLocations()
}

func generateNginxLocations() error {
	for _, route := range mergedNginxRoutes() {
		// The SPA fallback is not a generated location. A generated one would
		// render as `location ~ ^/.*$`, which nginx prefers over the plain
		// prefix locations that own /api/ and the other dynamic prefixes, so it
		// would answer JSON endpoints with HTML — and over `location /` as
		// well, so it would answer every static asset with the app shell. The
		// template owns the fallback itself, as a named location that only the
		// try_files chain reaches; see docker/runtime/nginx.conf.template.
		if route.templateOwned {
			continue
		}
		location, err := nginxLocationForRoute(route)
		if err != nil {
			return err
		}
		if _, err := fmt.Fprintf(os.Stdout, "%s {\n", location); err != nil {
			return err
		}
		if _, err := fmt.Fprintf(os.Stdout, "    proxy_pass %s;\n", nginxUpstreamVariable(route)); err != nil {
			return err
		}
		if _, err := fmt.Fprint(os.Stdout, "    include /etc/nginx/blade-agent-proxy.conf;\n}\n"); err != nil {
			return err
		}
	}
	return nil
}

// nginxPythonFallbackVariable names the nginx variable that answers "which
// Python upstream takes the requests Go does not serve".  It must stay a
// variable rather than a literal upstream name: the target depends on the
// worker count, which is a runtime setting, while this file is generated at
// build time and committed (CI re-runs `make routes` and rejects any drift).
// docker/runtime/nginx.conf.template defines the variable and entrypoint.sh
// picks its value — the single-worker upstream, or the hashed worker pool.
// Emitting a fixed upstream here pinned every fallback request, session
// creation among them, to one worker no matter how many were running (#2756).
const nginxPythonFallbackVariable = "$blade_agent_python_upstream"

// generateNginxMaps emits only http-context directives.  The generated route
// locations are included inside the server block, where nginx's `map`
// directive is illegal; keeping this companion file separate makes `nginx -t`
// validate the same layout that the runtime image consumes.
func generateNginxMaps() error {
	methodVariables := make(map[string][]string)
	for _, candidate := range mergedNginxRoutes() {
		// Keep the maps aligned with the generated locations: a template-owned
		// route has no generated location, so a method map for it would be
		// emitted and never referenced.
		if candidate.templateOwned {
			continue
		}
		methodVariable := nginxMethodVariable(candidate)
		dispatchMethods := nginxDispatchMethods(candidate)
		if previous, exists := methodVariables[methodVariable]; exists {
			if !sameMethods(previous, dispatchMethods) {
				return fmt.Errorf("nginx method variable collision for route %q", candidate.path)
			}
			continue
		}
		methodVariables[methodVariable] = dispatchMethods
	}
	variables := make([]string, 0, len(methodVariables))
	for variable := range methodVariables {
		variables = append(variables, variable)
	}
	sort.Strings(variables)
	firstBlock := true
	for _, methodVariable := range variables {
		if !firstBlock {
			if _, err := fmt.Fprintln(os.Stdout); err != nil {
				return err
			}
		}
		firstBlock = false
		if _, err := fmt.Fprintf(os.Stdout, "map $request_method %s {\n", methodVariable); err != nil {
			return err
		}
		if _, err := fmt.Fprintln(os.Stdout, "    default "+nginxPythonFallbackVariable+";"); err != nil {
			return err
		}
		for _, method := range methodVariables[methodVariable] {
			if _, err := fmt.Fprintf(os.Stdout, "    %s http://blade_agent_go;\n", method); err != nil {
				return err
			}
		}
		if _, err := fmt.Fprintln(os.Stdout, "}"); err != nil {
			return err
		}
	}

	return nil
}

func mergedNginxRoutes() []route {
	merged := make([]route, 0, len(routes))
	indexes := make(map[string]int, len(routes))
	for _, candidate := range routes {
		index, ok := indexes[candidate.path]
		if !ok {
			indexes[candidate.path] = len(merged)
			c := candidate
			c.methods = append([]string(nil), candidate.methods...)
			c.nginxMethods = append([]string(nil), candidate.nginxMethods...)
			merged = append(merged, c)
			continue
		}
		for _, method := range candidate.methods {
			seen := false
			for _, existing := range merged[index].methods {
				if existing == method {
					seen = true
					break
				}
			}
			if !seen {
				merged[index].methods = append(merged[index].methods, method)
			}
		}
		for _, method := range candidate.nginxMethods {
			seen := false
			for _, existing := range merged[index].nginxMethods {
				if existing == method {
					seen = true
					break
				}
			}
			if !seen {
				merged[index].nginxMethods = append(merged[index].nginxMethods, method)
			}
		}
	}
	return merged
}

func sameMethods(left, right []string) bool {
	if len(left) != len(right) {
		return false
	}
	for i := range left {
		if left[i] != right[i] {
			return false
		}
	}
	return true
}

func nginxMethodVariable(candidate route) string {
	methods := nginxDispatchMethods(candidate)
	sort.Strings(methods)
	parts := make([]string, 0, len(methods))
	for _, method := range methods {
		method = strings.ToLower(strings.TrimSpace(method))
		if method == "" {
			method = "any"
		}
		parts = append(parts, method)
	}
	if len(parts) == 0 {
		parts = []string{"any"}
	}
	// Keep generated variable names below nginx's default variables_hash
	// bucket size.  Routes sharing a method set intentionally share a map.
	return "$ba_" + strings.Join(parts, "_")
}

func nginxDispatchMethods(candidate route) []string {
	if len(candidate.nginxMethods) > 0 {
		return append([]string(nil), candidate.nginxMethods...)
	}
	return append([]string(nil), candidate.methods...)
}

func nginxUpstreamVariable(candidate route) string {
	return nginxMethodVariable(candidate)
}

func nginxLocation(pattern string) (string, error) {
	return nginxLocationForRoute(route{path: pattern})
}

func nginxLocationForRoute(candidate route) (string, error) {
	parts := splitPath(candidate.path)
	if len(parts) == 0 {
		return "location = /", nil
	}
	var b strings.Builder
	b.WriteString("location ~ ^/")
	for i, part := range parts {
		if i > 0 {
			b.WriteByte('/')
		}
		if strings.HasPrefix(part, "{") {
			name, suffix, valid := routeParameter(part)
			if !valid {
				return "", fmt.Errorf("invalid route parameter %q", part)
			}
			if strings.HasSuffix(name, "...") {
				if suffix != "" {
					return "", fmt.Errorf("invalid catch-all action %q", part)
				}
				name = strings.TrimSuffix(name, "...")
				if name == "" || strings.ContainsAny(name, "{}") {
					return "", fmt.Errorf("invalid route parameter %q", part)
				}
				// Starlette's `path` converter is `.*`: an empty value is
				// meaningful for `/files/`, `/serve/`, and `/download-dir/`.
				// The slash before the converter remains mandatory, so the
				// no-slash spelling still falls through to Python's 307.
				b.WriteString(".*")
				continue
			}
			if name == "" || strings.ContainsAny(name, "{}.") {
				return "", fmt.Errorf("invalid route parameter %q", part)
			}
			if exclusions := candidate.excludedValues[name]; len(exclusions) > 0 {
				values := make([]string, 0, len(exclusions))
				for value := range exclusions {
					if value == "" || strings.ContainsAny(value, `\\.^$*+?()[{|`) {
						return "", fmt.Errorf("invalid route exclusion %q", value)
					}
					values = append(values, regexp.QuoteMeta(value)+regexp.QuoteMeta(suffix)+"/?$")
				}
				sort.Strings(values)
				b.WriteString("(?!")
				for i, value := range values {
					if i > 0 {
						b.WriteByte('|')
					}
					b.WriteString(value)
				}
				b.WriteByte(')')
			}
			b.WriteString("[^/]+")
			b.WriteString(regexp.QuoteMeta(suffix))
			continue
		}
		// A literal dot is a real path segment in Python
		// (/preferences/sandbox.persistent_default) and QuoteMeta escapes it, so
		// it is allowed. The remaining metacharacters stay rejected: they would
		// mean the author wrote a pattern where a literal was expected, and
		// quoting that silently is worse than refusing to generate.
		if strings.ContainsAny(part, `\\^$*+?()[{|`) {
			return "", fmt.Errorf("invalid route segment %q", part)
		}
		b.WriteString(regexp.QuoteMeta(part))
	}
	// Match FastAPI's redirect-slashes behavior in the outer nginx layer too;
	// the Go handler receives the slash form and emits the canonical 307. Action
	// routes with a non-final path converter (files/{path...}/rename and /copy)
	// deliberately accept the slash spelling here as well. Their nginxMethods
	// sends the generic file methods to Go, where method-aware dispatch keeps
	// GET/PUT/DELETE on the generic route while POST is redirected by the action
	// route. Without this optional slash, a POST /rename/ is caught by the
	// generic files location and falls through to Python instead of redirecting.
	b.WriteString("/?")
	b.WriteByte('$')
	return b.String(), nil
}
