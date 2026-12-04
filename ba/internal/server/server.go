package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	redis "github.com/redis/go-redis/v9"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"runtime"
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
	"github.com/blade-hq/blade-agent/ba/internal/host/actiongate"
	"github.com/blade-hq/blade-agent/ba/internal/host/agentboard"
	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"github.com/blade-hq/blade-agent/ba/internal/host/feishu"
	"github.com/blade-hq/blade-agent/ba/internal/host/managedconnectors"
	"github.com/blade-hq/blade-agent/ba/internal/host/memory"
	"github.com/blade-hq/blade-agent/ba/internal/host/modelcatalog"
	"github.com/blade-hq/blade-agent/ba/internal/host/payloads"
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
	"github.com/blade-hq/blade-agent/ba/internal/pack"
	"github.com/blade-hq/blade-agent/ba/internal/packevents"
	"github.com/blade-hq/blade-agent/ba/internal/packfn"
	"github.com/blade-hq/blade-agent/ba/internal/packrecords"
	"github.com/blade-hq/blade-agent/ba/internal/packstate"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	bsspb "github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
	"github.com/blade-hq/blade-agent/ba/internal/runnerstream"
	"github.com/blade-hq/blade-agent/ba/internal/sandboxcluster"
	"github.com/blade-hq/blade-agent/ba/internal/sessioncap"
	"github.com/blade-hq/blade-agent/ba/internal/socketiogateway"
	"github.com/blade-hq/blade-agent/ba/internal/userhome"
	"github.com/blade-hq/blade-agent/ba/internal/visits"
)

type notFound struct {
	Error string `json:"error"`
}

type route struct {
	name                string
	path                string
	methods             []string
	handler             http.Handler
	excludedValues      map[string]map[string]struct{}
	excludedPrefixes    []string
	publicSharing       bool
	acceptTrailingSlash bool
	templateOwned       bool
	nginxMethods        []string
	// internal keeps a route out of the generated API document. It is the Go
	// equivalent of FastAPI's `include_in_schema=False`: the endpoint is real and
	// reachable, but it is not part of the surface callers integrate with, and
	// publishing it turns an internal API into an advertised one.
	//
	// /metrics is the current example. AGENTS.md forbids advertising the debug
	// log API the same way, and that one is already hidden on the Python side.
	internal bool
}

const (
	userPreferencesPath   = "/api/user/preferences"
	userPreferencePath    = "/api/user/preferences/{key}"
	pluginToolsPath       = "/api/sessions/{session_id}/plugin-tools/{operation}"
	persistentDefaultPath = "/api/users/me/preferences/sandbox.persistent_default"
	envBucketsPath        = "/api/user/env-buckets"
	envBucketPath         = "/api/user/env-buckets/{bucket...}"
)

var routes = append(cloneRoutes(unitRoutes), []route{
	{path: authLoginPath, methods: []string{http.MethodGet, http.MethodPost}},
	{path: authCallbackPath, methods: []string{http.MethodGet}},
	{path: authAccountPath, methods: []string{http.MethodGet}, internal: true},
	{path: feedbackConversationPath, methods: []string{http.MethodGet}, internal: true},
	{path: profilePath, methods: []string{http.MethodGet}},
	{path: stylesPath, methods: []string{http.MethodGet}},
	{path: styleSelectPath, methods: []string{http.MethodPost}},
	{path: stylesPath + "/reset", methods: []string{http.MethodPost}},
	{path: styleFilesPath, methods: []string{http.MethodGet}},
	{path: packsPath, methods: []string{http.MethodGet}},
	{path: packsPath + "/layout", methods: []string{http.MethodPost}},
	{path: packsPath + "/reset", methods: []string{http.MethodPost}},
	{path: packHTTPPath, methods: []string{http.MethodPost}},
	{path: packFilesPath, methods: []string{http.MethodGet}},
	// Public hook allowlist: key authentication is owned by serveHook, not login middleware.
	{path: packHookPath, methods: []string{http.MethodPost}},
	{path: packHookKeyPath, methods: []string{http.MethodGet, http.MethodPost}},
	{path: packSimulatedRecordsPath, methods: []string{http.MethodDelete}},
	{path: packEventsPath, methods: []string{http.MethodPost}},
	{path: packEventPath, methods: []string{http.MethodGet}},
	{path: packRecordsPath, methods: []string{http.MethodGet, http.MethodPost}},
	{path: packRecordPath, methods: []string{http.MethodPut, http.MethodDelete}},
	{path: packSessionByTagPath, methods: []string{http.MethodGet}},
	{path: memberMiniappPath, methods: []string{http.MethodPut}},
	{path: packSessionMembershipPath, methods: []string{http.MethodGet}},
	{path: packSessionCreatePath, methods: []string{http.MethodPost}},
	{path: packSessionStatusPath, methods: []string{http.MethodGet}},
	{path: subaccountsPath, methods: []string{http.MethodGet, http.MethodPost}},
	{path: subaccountCredentialPath, methods: []string{http.MethodPost}},
	{path: daemonWSPath, methods: []string{http.MethodGet}},
	{path: daemonTerminalPath, methods: []string{http.MethodGet}},
	{path: phoneDevicesPath, methods: []string{http.MethodGet}},
	{path: sessionTransfersPath, methods: []string{http.MethodPost}},
	{path: sessionTransferPath, methods: []string{http.MethodGet, http.MethodDelete}},
	{path: sessionTransferPath + "/chunk", methods: []string{http.MethodPut}},
	{path: sessionTransferPath + "/content", methods: []string{http.MethodGet}},
	{path: sessionTransferPath + "/commit", methods: []string{http.MethodPost}},
	{path: daemonTransferPath + "/chunk", methods: []string{http.MethodPut}},
	{path: daemonTransferPath + "/content", methods: []string{http.MethodGet}},
	{path: daemonTransferPath + "/state", methods: []string{http.MethodGet}},
	{path: daemonTransferPath + "/complete", methods: []string{http.MethodPost}},
	{path: daemonTransferPath + "/failed", methods: []string{http.MethodPost}},
	{path: browserWSPath, methods: []string{http.MethodGet}},
	{path: browserCommandPath, methods: []string{http.MethodPost}},
	{path: browserStatusPath, methods: []string{http.MethodGet}},
	{path: browserClientsPath, methods: []string{http.MethodGet}},
	{path: browserPath + "health", methods: []string{http.MethodGet}},
	{path: browserPath + "capability", methods: []string{http.MethodGet}},
	{path: browserPath + "tabs", methods: []string{http.MethodGet, http.MethodPost}},
	{path: browserPath + "tabs/{tab_id}", methods: []string{http.MethodDelete}},
	{path: browserPath + "tabs/{tab_id}/{op}", methods: []string{http.MethodPost}},
	{path: browserPath + "manual-control/{op}", methods: []string{http.MethodPost}},
	{path: browserPath + "stream", methods: []string{http.MethodGet}},
	{name: "sandbox_execute", path: "/api/sandbox/execute", methods: []string{http.MethodPost}},
	{name: "app_channel_ticket", path: "/api/app-channels", methods: []string{http.MethodPost}},
	{name: "app_channel_connect", path: "/api/app-channels/connect", methods: []string{http.MethodGet}},
	{name: "app_tools_connect", path: "/api/app-tools/connect", methods: []string{http.MethodGet}},
	{path: publicEndpointsPath, methods: []string{http.MethodGet}},
	// Engine.IO transport stays outside the generated REST document.
	{path: "/socket.io", acceptTrailingSlash: true, methods: []string{http.MethodGet, http.MethodPost, http.MethodOptions}, templateOwned: true},
	{path: "/api/plugins/catalog", methods: []string{http.MethodGet}},
	{path: connectorPackageValidationPath, methods: []string{http.MethodPost}},
	{path: fallbackEmailConfigPath, methods: []string{http.MethodGet, http.MethodPut}},
	{path: connectorListPath, methods: []string{http.MethodGet, http.MethodPost}},
	{path: feishuBotsPath, methods: []string{http.MethodGet, http.MethodPost}},
	{path: feishuBotPath, methods: []string{http.MethodGet}},
	{path: feishuBotActionsPath, methods: []string{http.MethodPost}},
	{path: feishuBotSubscriptionPath, methods: []string{http.MethodPost, http.MethodPatch}},
	{path: feishuBotDisconnectPath, methods: []string{http.MethodPost}},
	{path: feishuBotOperationPath, methods: []string{http.MethodPost}},
	{path: feishuBotFilesPath, methods: []string{http.MethodPost}},
	{path: feishuBotFilePath, methods: []string{http.MethodGet}},
	{path: connectorItemPath, methods: []string{http.MethodPatch, http.MethodDelete}},
	{path: actionBindingsPath, methods: []string{http.MethodGet, http.MethodPost}},
	{path: connectorRulesPath, methods: []string{http.MethodGet, http.MethodPut}},
	{path: connectorGuidePath, methods: []string{http.MethodGet}},
	{path: connectorConnectionPath, methods: []string{http.MethodGet, http.MethodPut, http.MethodDelete}},
	{path: connectorVerifyPath, methods: []string{http.MethodPost}},
	{path: connectorAuthorizationPath, methods: []string{http.MethodGet, http.MethodPost}},
	{path: connectorFilesPath, methods: []string{http.MethodPost}},
	{path: connectorFilePath, methods: []string{http.MethodGet}},
	{path: connectorPushSettingsPath, methods: []string{http.MethodGet, http.MethodPut}},
	{path: connectorDiagnosticsPath, methods: []string{http.MethodGet}},
	{path: connectorActivationPath, methods: []string{http.MethodPost}},
	{path: pluginConfigPath, methods: []string{http.MethodGet, http.MethodPut}},
	{path: pluginConfigPreparePath, methods: []string{http.MethodPost}},
	{path: fileOpenerOpenPath, methods: []string{http.MethodPost}},
	{path: fileOpenerCallPath, methods: []string{http.MethodPost}},
	{path: pluginFilesPath, methods: []string{http.MethodGet, http.MethodPut}},
	{path: "/api/plugin-mentions/{operation}", methods: []string{http.MethodPost}},
	{path: pluginToolsPath, methods: []string{http.MethodPost}},
	{path: pluginHostPath, methods: []string{http.MethodGet, http.MethodPost}},
	{path: "/api/admin/storage/sessions", methods: []string{http.MethodGet}},
	{path: "/api/admin/storage/compact", methods: []string{http.MethodPost}},
	{path: "/api/admin/storage/delete", methods: []string{http.MethodPost}},
	{path: "/api/admin/storage/jobs/{job_id}", methods: []string{http.MethodGet}},
	{path: adminRuntimeOpsOverviewPath, methods: []string{http.MethodGet}},
	{path: adminRuntimeOpsQueuesClearPath, methods: []string{http.MethodPost}},
	{path: adminRuntimeOpsQueuesResumePath, methods: []string{http.MethodPost}},
	{path: adminRuntimeOpsSessionKillPath, methods: []string{http.MethodPost}},
	{path: adminRuntimeOpsRetriesClearPath, methods: []string{http.MethodPost}},
	// Lite chat owns its own create-and-send entry. It does not reuse
	// /api/sessions because that path prepares a sandbox the lite runtime has no
	// container for, and because the queue has to be chosen where the session row
	// is written rather than after a runner has already claimed the work.
	// POST is the only supported method, but the route lists the others so a
	// wrong-method request reaches the handler and gets a 405. Declaring only
	// POST leaves the router to answer 404, which reads as "this endpoint does
	// not exist" and hides a client bug.
	{path: "/api/lite/sessions", methods: []string{http.MethodPost, http.MethodGet, http.MethodHead}},
	{path: "/api/lite/sessions/{rest...}", methods: []string{http.MethodPost, http.MethodGet, http.MethodHead}},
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
		name:    "sessions_create",
		path:    sessionListPath,
		methods: []string{http.MethodPost},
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
	{path: "/api/sessions/{session_id}/replay", methods: []string{http.MethodPost, http.MethodPatch}},
	{path: "/api/sessions/{session_id}/replay/preview", methods: []string{http.MethodGet}},
	{path: "/api/sessions/replay/import", methods: []string{http.MethodPost}},
	{path: "/api/sessions/{session_id}/runs/{run_id}", methods: []string{http.MethodGet}},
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
	{path: "/api/sessions/{session_id}/files/{file_path...}/rename", methods: []string{http.MethodPost}, nginxMethods: []string{http.MethodGet, http.MethodHead, http.MethodPut, http.MethodDelete, http.MethodPost}},
	{path: "/api/sessions/{session_id}/files/{file_path...}/copy", methods: []string{http.MethodPost}, nginxMethods: []string{http.MethodGet, http.MethodHead, http.MethodPut, http.MethodDelete, http.MethodPost}},
	{path: "/api/sessions/{session_id}/files/{file_path...}", methods: []string{http.MethodGet, http.MethodHead}},
	{path: "/api/sessions/{session_id}/files/{file_path...}", methods: []string{http.MethodPut}},
	{path: "/api/sessions/{session_id}/files/{file_path...}", methods: []string{http.MethodDelete}},
	{path: "/api/sessions/{session_id}/serve/{file_path...}", methods: []string{http.MethodGet, http.MethodHead}},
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
	// Only the credential write survives: model configuration moved to
	// /api/users/me/model-config, and Go keeps owning the encrypted key.
	{name: "user_preferences", path: userPreferencesPath, methods: []string{http.MethodGet}},
	{name: "user_preference", path: userPreferencePath, methods: []string{http.MethodGet, http.MethodPut}},
	{name: "session_background_list", path: backgroundPath, methods: []string{http.MethodGet}},
	{name: "session_background_detail", path: backgroundPath + "/{task_id}", methods: []string{http.MethodGet}},
	{name: "session_background_stop", path: backgroundPath + "/{task_id}/stop", methods: []string{http.MethodPost}},
	{name: "user_persistent_default", path: persistentDefaultPath, methods: []string{http.MethodGet, http.MethodPut}},
	{name: "user_env_buckets", path: envBucketsPath, methods: []string{http.MethodGet},
		nginxMethods: []string{http.MethodGet, http.MethodPut, http.MethodDelete}},
	{name: "user_env_bucket", path: envBucketPath, methods: []string{http.MethodGet, http.MethodPut, http.MethodDelete}},
	{name: "user_config", path: userConfigPath, methods: []string{http.MethodGet}},
	{name: "effective_config", path: effectiveConfigPath, methods: []string{http.MethodGet}},
	{name: "effective_config_asset", path: effectiveConfigAssetPath, methods: []string{http.MethodGet}},
	{name: "admin_model_config", path: adminModelConfigPrefix, methods: adminModelConfigMethods},
	{name: "admin_model_config_path", path: adminModelConfigPrefix + "/{path...}", methods: adminModelConfigMethods},
	{name: "runtime_config", path: runtimeConfigPath, methods: []string{http.MethodGet}},
	{name: "models_config", path: modelsConfigPath, methods: []string{http.MethodGet}},
	{name: "public_config", path: publicConfigPath, methods: []string{http.MethodGet}},
	{name: "agent_board_task_summary", path: boardTaskSummaryPath, methods: []string{http.MethodGet}},
	// Agent Board read routes. Writes (create, import, task runs) stay in
	// Python, so the same paths keep different owners per method.
	{name: "agent_board_projects", path: agentBoardProjectsPath, methods: []string{http.MethodGet}},
	{name: "agent_board_favorites", path: agentBoardFavoritesPath, methods: []string{http.MethodGet}},
	{name: "agent_board_drafts", path: agentBoardDraftsPath, methods: []string{http.MethodGet}},
	{name: "agent_board_project", path: agentBoardProjectPath, methods: []string{http.MethodGet},
		// `check-path` is a separate Python route that shares this prefix. Without
		// the exclusion the wildcard claims it and answers 404 from the project
		// handler, so the import dialog's existence check silently never runs.
		excludedValues: map[string]map[string]struct{}{
			"project_id": {"check-path": {}},
		}},
	{name: "agent_board_project_sessions", path: agentBoardProjectSessionsPath, methods: []string{http.MethodGet}},
	{name: "agent_board_tasks", path: agentBoardTasksPath, methods: []string{http.MethodGet}},
	{name: "agent_board_task", path: agentBoardTaskPath, methods: []string{http.MethodGet}},
	{name: "agent_board_members", path: agentBoardMembersPath, methods: []string{http.MethodGet}},
	{name: "agent_board_favorite", path: agentBoardFavoritePath, methods: []string{http.MethodPut, http.MethodDelete}},
	{name: "public_config_asset", path: publicConfigAssetPath, methods: []string{http.MethodGet}},
	{name: "preview_ports", path: previewPortsPath, methods: []string{http.MethodGet}},
	{name: "preview_port_acquire", path: previewPortsPath + "/acquire", methods: []string{http.MethodPost}},
	{name: "preview_port_release", path: previewPortsPath + "/{port}", methods: []string{http.MethodDelete}},
	{
		name: "sandbox_port_proxy", path: sandboxPortProxyPath,
		methods: sandboxPortProxyMethods, templateOwned: true,
	},
	{
		name: "sandbox_port_proxy_path", path: sandboxPortProxyDeepPath,
		methods: sandboxPortProxyMethods, templateOwned: true,
	},
	{
		name:         "site_visits",
		path:         visits.Path,
		methods:      []string{http.MethodGet, http.MethodPost},
		nginxMethods: []string{http.MethodGet, http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete, http.MethodHead, http.MethodOptions},
	},
	{
		name:     "metrics",
		path:     "/metrics",
		methods:  []string{http.MethodGet, http.MethodHead},
		internal: true,
	},
	{
		// Generated per request: public sharing and other startup switches decide
		// what this deployment answers, so a build-time snapshot would lie.
		name:    "openapi_document",
		path:    "/openapi.json",
		methods: []string{http.MethodGet, http.MethodHead},
	},
	{
		name:          "spa_fallback",
		path:          SPAFallbackPath,
		methods:       []string{http.MethodGet, http.MethodHead},
		templateOwned: true,
		excludedPrefixes: []string{
			"/api", "/api-registry", "/frontend_config", "/static", "/socket.io",
			"/proxy", "/app-proxy", "/ws", "/docs", "/assets", "/openapi.json", publicEndpointsPath,
		},
	},
}...)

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

func emptyWildcardSeparator(path string, pathParts []string, pathIndex, remaining int) bool {
	if remaining == 0 {
		if !strings.HasSuffix(path, "/") {
			return false
		}
		prefix := "/" + strings.Join(pathParts[:pathIndex], "/")
		trimmed := strings.TrimSuffix(path, "/")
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
	if ownsRouteIn(table, r) {
		return false
	}
	canonical := strings.TrimSuffix(r.URL.Path, "/")
	if strings.HasPrefix(canonical, "//") {
		return false
	}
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
	target := url.URL{Path: canonical, RawQuery: r.URL.RawQuery, ForceQuery: r.URL.ForceQuery}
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

func isInternalPath(path string) bool {
	return path == "/api/internal" || strings.HasPrefix(path, "/api/internal/") ||
		path == "/internal" || strings.HasPrefix(path, "/internal/")
}

func router(fallback *httputil.ReverseProxy) http.Handler {
	return routerWithRoutes(routes, fallback)
}

func routerWithRoutes(table []route, fallback *httputil.ReverseProxy) http.Handler {
	return routerWithRoutesPolicy(table, fallback, false)
}

func routerWithRoutesPolicy(table []route, fallback *httputil.ReverseProxy, publicSharingDisabled bool) http.Handler {
	return routerWithSessionAdmission(table, fallback, publicSharingDisabled)
}

func gatewayListenerHandler(internal, public http.Handler, daemonInternalOnListener bool) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if daemonInternalOnListener && strings.HasPrefix(r.URL.Path, "/internal/daemon/") ||
			r.URL.Path == "/api/internal/plugin-config/state" || strings.HasPrefix(r.URL.Path, "/api/internal/session-mcp/") || strings.HasPrefix(r.URL.Path, "/api/internal/runner/") {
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
	defer sandboxcluster.CloseConnections()
	configuration, err := config.Load()
	if err != nil {
		return fmt.Errorf("load configuration: %w", err)
	}
	go warmRunnerMemory()
	database, err := db.Open(ctx, db.Options{Workspace: configuration.Workspace, DatabaseURL: configuration.DatabaseURL})
	if err != nil {
		return fmt.Errorf("open database %s: %w", db.RedactURL(configuration.DatabaseURL), err)
	}
	defer database.Close()
	isPostgres := strings.HasPrefix(configuration.DatabaseURL, "postgres")
	runnerConsumer := NewRunnerConsumer(database, configuration.Workspace, isPostgres)
	if err := runnerConsumer.EnsureSchema(ctx); err != nil {
		return fmt.Errorf("prepare runner maintenance schema: %w", err)
	}
	go diag.WatchDBPool(ctx, database, "sessions")
	go metrics.WatchDBPool(ctx, database, "sessions")
	pythonPort := os.Getenv("BLADE_AGENT_INTERNAL_PORT")
	if pythonPort == "" {
		pythonPort = "18020"
	}
	pythonMetricsURLs := metrics.WorkerMetricsURLs("127.0.0.1", pythonPort, metrics.PythonWorkerCount())
	for _, url := range strings.Split(*runnerMetricsURL, ",") {
		if url = strings.TrimSpace(url); url != "" {
			pythonMetricsURLs = append(pythonMetricsURLs, url)
		}
	}
	fallback, authBaseURL, err := fallbackTarget(*fallbackURL, pythonPort)
	if err != nil {
		return err
	}
	driver := sessions.SQLite
	if isPostgres {
		driver = sessions.PostgreSQL
	}
	serviceKey, err := serviceauth.LoadOrCreate(configuration.Workspace)
	if err != nil {
		return fmt.Errorf("runner service key: %w", err)
	}
	chain, oauthConfig, closeChain, err := buildLocalAuthChain(ctx, configuration.RepoRoot, database, driver,
		db.Options{Workspace: configuration.Workspace, DatabaseURL: configuration.DatabaseURL})
	if err != nil {
		return err
	}
	defer closeChain()
	if chain.users.DB != database {
		go diag.WatchDBPool(ctx, chain.users.DB, "identity")
		go metrics.WatchDBPool(ctx, chain.users.DB, "identity")
	}
	authClient := auth.NewClient(chain)
	socketBusinessLicense := func(ctx context.Context, identity socketiogateway.Identity) error {
		token := identity.Token
		if sessioncap.SessionID(identity.UserID) != "" {
			token = ""
		}
		return chain.licenseError(ctx, token)
	}
	consoleAuth := chain.consoleIdentity
	socketAuth := chain.socketIdentity
	oauthEndpoint := oauthConfig.OAuth.InternalEndpoint
	sessionHandler := NewSessionHandler(database, authClient, configuration.Workspace)
	var sessionListHandler http.Handler = sessionHandler
	if strings.TrimSpace(os.Getenv("BLADE_EXAMPLE_SESSION_PATHS")) != "" {
		sessionHandler.SetExampleImporter(newExampleImporter(database, configuration.Workspace, authBaseURL, strings.HasPrefix(configuration.DatabaseURL, "postgres")))
	}

	nodeID := sandboxports.ResolveHostID()
	sandboxTelemetry, telemetryErr := sandboxmetrics.NewBSS()
	var consoleSampler sessionconsole.Sampler
	if telemetryErr == nil {
		consoleSampler = sandboxTelemetry
		defer sandboxTelemetry.Close()
	} else {
		log.Printf("session console BSS telemetry unavailable: %v", telemetryErr)
	}
	consoleHandler := &sessionConsoleHandler{database: database, identity: consoleAuth}
	secretsDir, controlDir := pluginconfig.SecretsDir, pluginconfig.ControlDir
	if runtime.GOOS == "darwin" {
		// Native development has no /app volume; keep its keys in this workspace.
		secretsDir, controlDir = filepath.Join(configuration.Workspace, ".plugin-secrets"), filepath.Join(configuration.Workspace, ".plugin-control")
	}
	pluginConfigStore, pluginConfigErr := pluginconfig.New(ctx, database, secretsDir, controlDir)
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
			if strings.HasPrefix(credential.Token, serviceauth.PurposePrefix) {
				scoped, e := serviceauth.OpenCredential(serviceKey, credential.Token, time.Now())
				if e != nil {
					return "", e
				}
				credential.Token = scoped.Token
			}
			profile, err := organizationClient.Me(ctx, credential.Token)
			if err != nil {
				return "", err
			}
			return profile.OrgID, nil
		}
	}

	redisURL := os.Getenv("BLADE_RUNNER_REDIS_URL")
	if redisURL == "" {
		return errors.New("BLADE_RUNNER_REDIS_URL is required")
	}
	redisOptions, err := redis.ParseURL(redisURL)
	if err != nil {
		return errors.New("invalid runner Redis configuration")
	}
	stateOptions := *redisOptions
	stateOptions.ContextTimeoutEnabled = true
	// GETDEL is single-use. A retry after a lost reply would report a false miss.
	stateOptions.MaxRetries = -1
	stateRedis := redis.NewClient(&stateOptions)
	defer stateRedis.Close()
	// The lite router queues runs itself, so the queue has to exist before the
	// route table is assembled rather than alongside the runner wiring below.
	liteQueue := runner.NewRedisClient(*redisOptions)
	defer liteQueue.Client.Close()
	login := &oauthLogin{config: oauthConfig, chain: chain, redis: stateRedis}
	if !oauthConfig.OAuth.Mock {
		login.oidc = bladeauth.NewOIDCClient(oauthConfig.OAuth)
	}
	appTools := apprpc.New(ctx, redisOptions, func(ctx context.Context, r *http.Request) (string, error) {
		if consoleAuth == nil {
			return "", errors.New("application authentication unavailable")
		}
		user, _, err := consoleAuth(ctx, r)
		return user, err
	})
	defer appTools.Close()
	pluginStore := &sessionmcp.Store{DB: database, Postgres: driver == sessions.PostgreSQL, Workspace: configuration.Workspace, Config: pluginConfigurationProvider{store: pluginConfigStore}, Connections: pluginConfigStore}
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
	adminModelConfigHandler := &AdminModelConfigHandler{
		Identity: consoleAuth,
		Admin:    consoleHandler.admin,
		Upstream: runnerQuery.AdminModelConfig,
	}
	packages, err := sessionmcp.LoadBuiltinPackages(filepath.Join(configuration.RepoRoot, "builtin", "plugins"))
	if err != nil {
		return fmt.Errorf("load built-in plugins: %w", err)
	}
	pluginStore.BuiltinPackages = packages
	pluginConfigHTTP.builtinPackages = packages
	emailService := &pluginconfig.EmailService{Store: pluginConfigStore}
	pluginStore.FallbackEmail = emailService
	var emailRead func(context.Context, sessionmcp.Identity, string) ([]byte, error)
	pluginDispatcher := sessionmcp.NewDispatcher(pluginStore, fallbackEmailConnector(emailService, func(ctx context.Context, id sessionmcp.Identity, path string) ([]byte, error) {
		if emailRead == nil {
			return nil, errors.New("文件服务尚未就绪")
		}
		return emailRead(ctx, id, path)
	}, builtinKnowledgeConnector(runnerQuery, appToolConnector(appTools, hostGateway.connector(pluginConnector(runnerQuery))))))

	managedBrokers := map[string]*managedconnectors.Broker{}
	pluginStore.ManagedConnectors = map[string]sessionmcp.ManagedConnector{}
	swClient := managedconnectors.NewSuperWorkClient(os.Getenv("BLADE_SERVICE_SUPERWORK_URL"))
	for _, d := range managedconnectors.Definitions() {
		broker := &managedconnectors.Broker{ConnectorName: d.Name, Store: pluginConfigStore, SuperWork: swClient}
		if d.Provider == "feishu" {
			broker = feishu.NewBroker(pluginConfigStore, swClient)
		}
		managedBrokers[d.Name] = broker
		pluginStore.ManagedConnectors[d.Name] = sessionmcp.ManagedConnector{Admission: managedConnectorAdmission(broker), CheckTool: broker.CheckTool, Rules: managedConnectorRules(broker)}
	}
	connectorHTTP := &connectorHandler{email: emailService, config: pluginConfigHTTP, store: pluginStore, dispatcher: pluginDispatcher, managed: managedBrokers, cookieName: oauthConfig.Cookie.CookieName(), resolvePAT: func(ctx context.Context, token, subject string) (string, error) {
		if strings.HasPrefix(token, serviceauth.PurposePrefix) {
			scoped, err := serviceauth.OpenCredential(serviceKey, token, time.Now())
			if err != nil {
				return "", err
			}
			token = scoped.Token
		}
		return userPATResolver(oauthEndpoint)(ctx, token, subject)
	}}
	defer pluginDispatcher.Close()
	pluginHTTP := &pluginDispatchHandler{DB: database, Postgres: driver == sessions.PostgreSQL, Dispatcher: pluginDispatcher, Store: pluginStore, Identity: consoleAuth, Notify: hostGateway.notify}
	pluginInternal := &pluginDispatchHandler{DB: database, Postgres: driver == sessions.PostgreSQL, Dispatcher: pluginDispatcher, Store: pluginStore, Notify: hostGateway.notify}
	packStore, err := pack.New(database, driver == sessions.PostgreSQL, configuration.RepoRoot)
	if err != nil {
		return err
	}
	sessionHandler.packs = packStore
	packHTTP := &packHandler{store: packStore, auth: authClient}
	packHTTPProxy := &packHTTPHandler{store: packStore, auth: authClient, secrets: pluginConfigStore}
	unitHTTP := &unitHandler{secrets: pluginConfigStore, store: packStore, auth: authClient, admin: consoleHandler, brandSettingsURL: brandSettingsURL(oauthConfig.OAuth.PublicEndpoint)}
	// Pack event planning starts compilation on the first function call.
	packfn.SetCacheDir(filepath.Join(configuration.Workspace, ".packfn-cache"))
	packEventStore := packevents.Store{Store: packstate.Store{DB: database, Postgres: driver == sessions.PostgreSQL, Packs: packStore}}
	packEventHTTP := &packEventService{workspace: configuration.Workspace, store: packEventStore, auth: authClient}
	packRecordStore := packrecords.Store{Store: packEventStore.Store}
	packRecordHTTP := &packRecordHandler{store: packRecordStore, auth: authClient}
	pluginInternal.PackSources = packRecordStore.Sources
	extraInfoHandler := NewSessionExtraInfoHandler(database, driver, authClient)
	userSettingsStore := userprefs.NewStore(database, driver == sessions.PostgreSQL)
	preferenceHandlers := NewUserPreferenceHandlers(userSettingsStore, authClient)
	envHandlers := NewUserEnvHandlers(userSettingsStore, authClient)
	agentBoardStore := agentboard.NewStore(database, driver == sessions.PostgreSQL)
	boardTaskSummaryHandler := NewBoardTaskSummaryHandler(agentBoardStore, authClient)
	agentBoardReadHandler := NewAgentBoardReadHandler(agentBoardStore, authClient)
	userConfigHandler := NewUserConfigHandler(authClient, oauthEndpoint)
	catalogStore, catalogErr := modelcatalog.NewStore(context.Background(), database, driver == sessions.PostgreSQL)
	if catalogErr != nil {
		// The cache table is Go-owned and must exist before the route serves.
		// Failing startup is safer than serving every request from Python.
		return fmt.Errorf("model catalogue cache unavailable: %w", catalogErr)
	}
	catalogService := modelcatalog.NewService(catalogStore, modelsUpstream(runnerQuery))
	catalogService.Start()
	defer catalogService.Close()
	runtimeConfigHandler := NewRuntimeConfigHandler(userSettingsStore, catalogService, authClient)
	var publicConfigAssets publicConfigAssetClient
	if !oauthConfig.OAuth.Mock {
		publicConfigAssets = bladeauth.NewAssetClient(oauthConfig.OAuth, nil)
	}
	publicConfigHandler := NewPublicConfigHandler(publicConfigAssets)
	daemons := &daemonChannel{
		ctx: ctx, db: database, keyIdentity: chain.browserIdentity, checkKey: chain.checkLocalRevocation,
		userIdentity: chain.ResolveUserID, capture: runnerQuery.DeliverDaemonCapture,
		connections: make(map[string]*daemonConnection),
	}
	transferStore := &computerTransferStore{
		root:     filepath.Join(configuration.Workspace, ".transfers"),
		lifetime: ctx,
		entries:  make(map[string]*computerTransfer),
	}
	transfers := &computerTransfers{store: transferStore, daemons: daemons}
	sessionTransfers := auth.RequireAuthenticated(authClient, http.HandlerFunc(transfers.session))
	browserChannel := newBrowserChannel(ctx, database, chain.browserIdentity)
	browserHandler := newSessionBrowser()
	configureSessionBrowser(browserHandler, database, driver == sessions.PostgreSQL, publicConfigHandler, runnerQuery)
	sessionReader := sessions.NewReader(database, driver)
	// Search only signals the durable backlog. Coalesce wake-ups and keep
	// the service call off the request path; the worker also polls the DB.
	searchRefresh := make(chan struct{}, 1)
	refreshSearch := func() {
		select {
		case searchRefresh <- struct{}{}:
		default:
		}
	}
	sessionReader.SetSearchRefresh(refreshSearch)
	sessionHandler.reader.SetSearchRefresh(refreshSearch)
	go func() {
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				select {
				case <-searchRefresh:
					wakeCtx, cancel := context.WithTimeout(ctx, time.Second)
					var result struct{}
					err := runnerQuery.SessionMaintenance(wakeCtx, map[string]any{"operation": "search-refresh"}, &result)
					cancel()
					if err != nil && ctx.Err() == nil {
						log.Printf("wake search index worker: %v", err)
					}
				default:
				}
			}
		}
	}()
	portProxy := NewSandboxPortProxy(
		authClient, database,
		sandboxports.NewStore(database, driver == sessions.PostgreSQL), oauthConfig.Config)
	configureBSSPortProxy(portProxy, database, driver == sessions.PostgreSQL)
	previewPorts := newRootPreviewPorts(portProxy, configuration.Workspace)
	defer previewPorts.Close()
	go previewPorts.Run(ctx)
	retainedWorker := authBaseURL
	previewTarget, _ := url.Parse(retainedWorker)
	previewControl := previewPorts.Control(newCORSStrippingReverseProxy(previewTarget))
	versionResolver, err := newSessionVersionPathResolver(sessionReader, configuration.Workspace)
	if err != nil {
		return fmt.Errorf("configure history version resolver: %w", err)
	}
	sessionReader.SetUserIDResolver(versionResolver.ResolveUserID, versionResolver.usesBladeOS())
	pluginStore.Local = &sessionmcp.LocalConnectors{
		BuiltinRoot: filepath.Join(configuration.RepoRoot, "builtin", "connectors"),
		CacheRoot:   filepath.Join(configuration.Workspace, ".connector-cache"),
		UserHome: func(ctx context.Context, user string) (string, error) {
			owner, err := versionResolver.ResolveUserID(ctx, user)
			if err != nil {
				return "", err
			}
			if versionResolver.usesBladeOS() {
				home := filepath.Join(versionResolver.userFilesRoot, owner)
				info, err := os.Lstat(home)
				if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
					return "", sessions.ErrResolvedUserHomeMissing
				}
				return home, nil
			}
			return filepath.Join(configuration.Workspace, "users", localUserHomeName(owner)), nil
		},
	}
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
	projection := sessions.NewHistoryProjection(database)
	fileHistoryLoader.Projection = projection
	sessionHandler.historyProjection = projection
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
	}
	var bssClient bsspb.FileServiceClient
	var bssToken string
	target := strings.TrimSpace(os.Getenv("BLADE_SERVICE_SANDBOX_URL"))
	bssToken = strings.TrimSpace(os.Getenv("BLADE_SANDBOX_SERVICE_TOKEN"))
	if (target == "" || bssToken == "") && !sandboxcluster.Enabled() {
		return fmt.Errorf("BSS file routes require BLADE_SERVICE_SANDBOX_URL and BLADE_SANDBOX_SERVICE_TOKEN")
	}
	var bssLifecycle bsspb.LifecycleServiceClient
	if !sandboxcluster.Enabled() {
		connection, dialErr := sandboxcluster.Connection(target)
		if dialErr != nil {
			return fmt.Errorf("configure BSS file client: %w", dialErr)
		}
		bssClient = bsspb.NewFileServiceClient(connection)
		bssLifecycle = bsspb.NewLifecycleServiceClient(connection)
	}
	workspaceOptions.DaemonSession = func(ctx context.Context, id, ownerID string) (DaemonFileDelegate, bool, error) {
		if sessionReader != nil {
			if s, err := sessionReader.Get(ctx, id); err == nil && s.RuntimeKind == liteRuntimeKind {
				return nil, false, nil
			}
		}
		if bssClient != nil || sandboxcluster.Enabled() {
			sandboxUserID, identityErr := resolveBSSSandboxUserID(ctx, database, driver == sessions.PostgreSQL, ownerID)
			if identityErr != nil {
				return nil, true, identityErr
			}
			fileClient, lifecycleClient := bssClient, bssLifecycle
			fileToken := bssToken
			fileRoute := sandboxcluster.Route{GRPCEndpoint: target}
			if sandboxcluster.Enabled() {
				route, routeErr := sandboxcluster.Resolve(ctx, sandboxUserID)
				if routeErr != nil {
					return nil, true, routeErr
				}
				conn, connErr := sandboxcluster.Connection(route.GRPCEndpoint)
				if connErr != nil {
					return nil, true, connErr
				}
				fileClient, lifecycleClient = bsspb.NewFileServiceClient(conn), bsspb.NewLifecycleServiceClient(conn)
				fileToken = route.ServiceToken
				fileRoute = route
			}
			viewerID, _ := auth.UserIDFromContext(ctx)
			delegate, delegateErr := newBSSWorkspaceFiles(ctx, sessionReader, fileClient, lifecycleClient, fileToken, id, ownerID, sandboxUserID, viewerID)
			if delegateErr == nil {
				delegate.prepareAssets = func(ctx context.Context) error {
					return runnerQuery.PublishSandboxAssets(ctx, serverapi.Lookup{SessionID: id, UserID: ownerID}, fileRoute)
				}
			}
			return delegate, true, delegateErr
		}
		return nil, true, fmt.Errorf("BSS file delegate is unavailable")
	}
	workspaceRead := NewWorkspaceFileHandlers(workspaceOptions)
	workspaceWrite := NewWorkspaceWriteHandlers(workspaceOptions)
	emailRead = fallbackEmailAttachmentReader(workspaceRead)
	fileOrigin := pluginFileOrigin("/etc/blade/endpoints.json")
	pluginFiles := &pluginFileService{Origin: fileOrigin, ManagedBrokers: managedBrokers, ManagedIdentity: pluginConfigHTTP.identityForUser, Resolve: func(ctx context.Context, id string) (*workspace.PinnedRoot, error) {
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
	fileOpenerHTTP := &fileOpenerHandler{Identity: consoleAuth, Owner: pluginHTTP.owner, Opener: pluginStore.ResolveFileOpener, Resolve: pluginFiles.Resolve, Dispatcher: pluginDispatcher, Key: string(serviceKey)}
	if !versionResolver.usesBladeOS() {
		allowSessionLocalRoot := func(context.Context) bool { return false }
		workspaceRead.Resolver.AllowUserHome = allowSessionLocalRoot
		workspaceWrite.Resolver.AllowUserHome = allowSessionLocalRoot
	}
	topicSessionFiles := workspaceRead.Resolver
	if versionResolver.usesBladeOS() {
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
			requireSnapshot := isProjectSession && sessionHasSolutionIdentity(*s)
			skillSnapshot, homeErr := resolveSessionSkillSnapshot(
				ctx, configuration.Workspace, id, *s, versionResolver,
			)
			if homeErr != nil {
				return ExportSource{}, homeErr
			}
			return ExportSource{Workspace: workspaceRoot, Metadata: metadataRoot, SkillSnapshot: skillSnapshot, RequireSkillSnapshot: requireSnapshot}, nil
		},
		ProjectSharedTurns: func(ctx context.Context, records []map[string]any) ([]projections.TurnProjection, error) {
			var entries, annotations []map[string]any
			for _, record := range records {
				kind, _ := record["kind"].(string)
				if sessions.IsDetachedAnnotation(kind) {
					annotations = append(annotations, record)
				} else {
					entries = append(entries, record)
				}
			}
			return projector.ProjectHistory(ctx, entries, annotations, "", false)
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
	backgroundHandler := &sessionBackground{versions: versionResolver, command: func(user string, task *runner.BackgroundTask) runner.BackgroundCommand {
		return backgroundBSSCommand(database, driver == sessions.PostgreSQL, user, task)
	}}
	originHTTP := &actionOriginHandler{store: &actiongate.Store{DB: database, Postgres: driver == sessions.PostgreSQL}, identity: consoleAuth, key: serviceKey}
	runnerQueue := runner.NewRedisClient(*redisOptions)
	defer runnerQueue.Client.Close()
	maintenanceQuery := retainedRunnerMaintenance{Fallback: retainedWorker, Key: serviceKey}
	storageHTTP := &adminStorageHandler{
		console: consoleHandler, maintenance: maintenanceQuery,
		store: sessions.StorageGovernance{DB: database, Workspace: configuration.Workspace, Activity: runnerQueue},
	}
	runtimeOpsHTTP := &adminRuntimeOpsHandler{
		console:  consoleHandler,
		db:       database,
		postgres: driver == sessions.PostgreSQL,
		redis:    runnerQueue,
	}
	liteHandler := newLiteHandler(database, driver == sessions.PostgreSQL, configuration.Workspace, liteQueue, sessionHandler.authenticate, "http://127.0.0.1:"+pythonPort, serviceKey)
	createHomeOptions := versionResolver.homeOptions()
	createHomeOptions.HTTPClient = nil // Use the 5-second HOME admission budget.
	createHomeOptions.RetryNotFound = true
	createHomeOptions.RequireDirectory = true
	createHomes, err := userhome.New(createHomeOptions)
	if err != nil {
		return err
	}
	createPlugins, err := loadCreateBuiltinPlugins(configuration.RepoRoot)
	if err != nil {
		return err
	}
	baVersion := strings.TrimPrefix(os.Getenv("BLADE_AGENT_VERSION"), "v")
	if baVersion == "" {
		baVersion = "development"
	}
	sandboxImage := strings.TrimSpace(os.Getenv("SANDBOX_IMAGE"))
	sandboxVersion := "latest"
	if sandboxImage != "" {
		_, sandboxVersion, _ = strings.Cut(filepath.Base(sandboxImage), ":")
	}
	createSession := &createSessionHandler{
		auth: authClient, sessions: sessionHandler, models: runtimeConfigHandler,
		store: &createSessionStore{db: database, postgres: driver == sessions.PostgreSQL, workspace: configuration.Workspace, activity: runnerQueue},
		homes: createHomes, sandboxConfigured: target != "" || sandboxcluster.Enabled(),
		repo: configuration.RepoRoot, builtinPlugins: createPlugins, python: runnerQuery,
		baVersion: baVersion, sandboxVersion: sandboxVersion,
	}
	activeRoutes := cloneRoutes(routes)
	bindUnitRoutes(activeRoutes, unitHTTP)
	frontendHandler := NewFrontendHandler(configuration.FrontendDist)
	publicSharingEnabled := strings.ToLower(os.Getenv("BLADE_PUBLIC_SHARING")) == "true"
	if !publicSharingEnabled {
		activeRoutes = filterPublicSharingRoutes(activeRoutes)
	}
	for i := range activeRoutes {
		switch activeRoutes[i].path {
		case actionBindingsPath:
			activeRoutes[i].handler = originHTTP
		case backgroundPath, backgroundPath + "/{task_id}", backgroundPath + "/{task_id}/stop":
			activeRoutes[i].handler = auth.RequireOwnedSession(authClient, database, backgroundHandler)
		case daemonWSPath:
			activeRoutes[i].handler = http.HandlerFunc(daemons.websocket)
		case daemonTerminalPath:
			activeRoutes[i].handler = http.HandlerFunc(daemons.terminal)
		case phoneDevicesPath:
			activeRoutes[i].handler = auth.RequireAuthenticated(authClient, http.HandlerFunc(daemons.phoneDevices))
		case sessionTransfersPath, sessionTransferPath, sessionTransferPath + "/chunk", sessionTransferPath + "/content", sessionTransferPath + "/commit":
			activeRoutes[i].handler = sessionTransfers
		case daemonTransferPath + "/chunk", daemonTransferPath + "/content", daemonTransferPath + "/state", daemonTransferPath + "/complete", daemonTransferPath + "/failed":
			activeRoutes[i].handler = http.HandlerFunc(transfers.ticket)
		case browserWSPath:
			activeRoutes[i].handler = http.HandlerFunc(browserChannel.websocket)
		case browserCommandPath:
			activeRoutes[i].handler = auth.RequireAuthenticated(authClient, http.HandlerFunc(browserChannel.command))
		case browserStatusPath, browserClientsPath:
			activeRoutes[i].handler = auth.RequireAuthenticated(authClient, http.HandlerFunc(browserChannel.status))
		case browserPath + "capability", browserPath + "health", browserPath + "tabs", browserPath + "tabs/{tab_id}", browserPath + "tabs/{tab_id}/{op}", browserPath + "manual-control/{op}":
			activeRoutes[i].handler = auth.RequireOwnedSession(authClient, database, browserHandler)
		case browserPath + "stream":
			activeRoutes[i].handler = auth.RequireOwnedSessionWithQueryToken(authClient, database, browserHandler)
		case fallbackEmailConfigPath, feishuBotsPath, feishuBotPath, feishuBotActionsPath, feishuBotSubscriptionPath, feishuBotDisconnectPath, feishuBotOperationPath, feishuBotFilesPath, feishuBotFilePath, connectorRulesPath, connectorGuidePath, connectorPushSettingsPath, connectorFilesPath, connectorFilePath, connectorAuthorizationPath, connectorDiagnosticsPath, connectorPackageValidationPath, connectorListPath, connectorItemPath, connectorConnectionPath, connectorVerifyPath, connectorActivationPath:
			activeRoutes[i].handler = connectorHTTP
		case "/api/sandbox/execute":
			activeRoutes[i].handler = auth.RequireAuthenticated(authClient, SandboxExecuteHandler(func(ctx context.Context, user string) (string, error) {
				return resolveBSSSandboxUserID(ctx, database, driver == sessions.PostgreSQL, user)
			}, func(ctx context.Context, subject, script, cwd string, timeout time.Duration) (execution.ScriptResult, error) {
				owner, ok := auth.UserIDFromContext(ctx)
				if !ok || owner == "" {
					return execution.ScriptResult{}, errors.New("authenticated sandbox owner is required")
				}
				return execution.ExecuteSandboxScript(ctx, subject, script, cwd, timeout, func(ctx context.Context, route sandboxcluster.Route) error {
					return runnerQuery.PublishSandboxAssets(ctx, serverapi.Lookup{SessionID: "user:" + owner, UserID: owner}, route)
				})
			}))
		case "/api/app-tools/connect":
			activeRoutes[i].handler = appTools
		case "/api/plugins/catalog":
			activeRoutes[i].handler = http.HandlerFunc(pluginConfigHTTP.catalog)
		case pluginConfigPath, pluginConfigPreparePath, pluginHostPath:
			activeRoutes[i].handler = pluginConfigHTTP
		case topicAssetsPath, topicAssetFilePath, topicAssetUploadPath, topicAssetFoldersPath, topicAgentFilesPath, topicAgentContentPath, topicAgentSubmitPath:
			activeRoutes[i].handler = topicAssetHandler
		case fileOpenerOpenPath, fileOpenerCallPath:
			activeRoutes[i].handler = fileOpenerHTTP
		case pluginFilesPath:
			activeRoutes[i].handler = pluginFiles
		case pluginToolsPath, "/api/plugin-mentions/{operation}":
			activeRoutes[i].handler = pluginHTTP
		case "/api/admin/storage/sessions", "/api/admin/storage/compact", "/api/admin/storage/delete", "/api/admin/storage/jobs/{job_id}":
			activeRoutes[i].handler = storageHTTP
		case adminRuntimeOpsOverviewPath, adminRuntimeOpsQueuesClearPath, adminRuntimeOpsQueuesResumePath, adminRuntimeOpsSessionKillPath, adminRuntimeOpsRetriesClearPath:
			activeRoutes[i].handler = runtimeOpsHTTP
		case "/api/sessions/console", "/api/sessions/console/sandboxes", "/api/sessions/console/users", "/api/sessions/console/snapshot", "/api/sessions/console/{console_id}/series":
			activeRoutes[i].handler = consoleHandler
		case extraInfoByTaskPath, extraInfoPostPath, extraInfoGetPath:
			activeRoutes[i].handler = extraInfoHandler
		case "/api/sessions/{session_id}/runs/{run_id}":
			activeRoutes[i].handler = historyHandler.RunResultHandler()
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
			if activeRoutes[i].methods[0] == http.MethodPost {
				activeRoutes[i].handler = createSession
			} else {
				activeRoutes[i].handler = sessionListHandler
			}
		case sessionDetailPath:
			activeRoutes[i].handler = sessionHandler
		case "/api/sessions/{session_id}/replay", "/api/sessions/{session_id}/replay/preview":
			activeRoutes[i].handler = sessionHandler.replayHandler(database, driver == sessions.PostgreSQL, versionResolver)
		case "/api/sessions/replay/import":
			activeRoutes[i].handler = sessionHandler.importReplayHandler(database, driver == sessions.PostgreSQL)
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
			activeRoutes[i].handler = auth.RequireOwnedSession(
				authClient, database, http.HandlerFunc(checkpointHandler.Checkpoints),
			)
		case "/api/sessions/{session_id}/export":
			activeRoutes[i].handler = auth.RequireReadableSessionWithQueryToken(
				authClient, database, http.HandlerFunc(exportHandler.export),
			)
		case "/api/sessions/{session_id}/share":
			activeRoutes[i].handler = exportHandler.CreateShareHandler()
		case "/api/sessions/{session_id}/share/{token}":
			activeRoutes[i].handler = exportHandler.RevokeShareHandler()
		case "/api/share/{token}/media/{asset_id}":
			activeRoutes[i].handler = exportHandler.PublicImagesHandler(configuration.Workspace)
		case "/api/share/{token}":
			activeRoutes[i].handler = exportHandler.PublicShareHandler()
		case packHTTPPath:
			activeRoutes[i].handler = packHTTPProxy
		case stylesPath, styleSelectPath, stylesPath + "/reset", styleFilesPath, profilePath, packsPath, packsPath + "/layout", packsPath + "/reset", packFilesPath, memberMiniappPath:
			activeRoutes[i].handler = packHTTP
		case packHookPath:
			activeRoutes[i].handler = http.HandlerFunc(packEventHTTP.serveHook)
		case packHookKeyPath:
			activeRoutes[i].handler = http.HandlerFunc(packEventHTTP.hookKeyHandler)
		case packEventsPath, packEventPath, packSessionByTagPath, packSessionMembershipPath:
			activeRoutes[i].handler = packEventHTTP
		case packSessionCreatePath:
			activeRoutes[i].handler = auth.RequireAuthenticated(authClient, http.HandlerFunc(packEventHTTP.createSession))
		case packSessionStatusPath:
			activeRoutes[i].handler = auth.RequireAuthenticated(authClient, http.HandlerFunc(packEventHTTP.sessionStatus))
		case packRecordsPath, packRecordPath, packSimulatedRecordsPath:
			activeRoutes[i].handler = packRecordHTTP
		case userPreferencesPath:
			activeRoutes[i].handler = preferenceHandlers.PreferencesHandler()
		case userPreferencePath:
			activeRoutes[i].handler = preferenceHandlers.PreferenceHandler()
		case persistentDefaultPath:
			activeRoutes[i].handler = preferenceHandlers.PersistentDefaultHandler()
		case envBucketsPath:
			activeRoutes[i].handler = envHandlers.ListHandler()
		case "/api/lite/sessions", "/api/lite/sessions/{rest...}":
			activeRoutes[i].handler = liteHandler
		case envBucketPath:
			activeRoutes[i].handler = envHandlers.BucketHandler()
		case "/openapi.json":
			activeRoutes[i].handler = newAPIDocumentHandler(publicSharingEnabled)
		case SPAFallbackPath:
			if frontendHandler.Available() {
				activeRoutes[i].handler = frontendHandler
			}
		case userConfigPath:
			activeRoutes[i].handler = userConfigHandler.Handler()
		case subaccountsPath, subaccountCredentialPath:
			activeRoutes[i].handler = subaccountsHandler(authClient, oauthEndpoint)
		case boardTaskSummaryPath:
			activeRoutes[i].handler = boardTaskSummaryHandler.Handler()
		case agentBoardProjectsPath:
			activeRoutes[i].handler = agentBoardReadHandler.ListProjects()
		case agentBoardFavoritesPath:
			activeRoutes[i].handler = agentBoardReadHandler.ListFavorites()
		case agentBoardDraftsPath:
			activeRoutes[i].handler = agentBoardReadHandler.ListDrafts()
		case agentBoardProjectPath:
			activeRoutes[i].handler = agentBoardReadHandler.GetProject()
		case agentBoardProjectSessionsPath:
			activeRoutes[i].handler = agentBoardReadHandler.ListProjectSessions()
		case agentBoardTasksPath:
			activeRoutes[i].handler = agentBoardReadHandler.BoardTasks(configuration.Workspace, false)
		case agentBoardTaskPath:
			activeRoutes[i].handler = agentBoardReadHandler.BoardTasks(configuration.Workspace, true)
		case agentBoardMembersPath:
			activeRoutes[i].handler = agentBoardReadHandler.ListMembers()
		case agentBoardFavoritePath:
			activeRoutes[i].handler = agentBoardReadHandler.SetFavorite()
		case effectiveConfigPath:
			activeRoutes[i].handler = userConfigHandler.ManifestHandler()
		case effectiveConfigAssetPath:
			activeRoutes[i].handler = userConfigHandler.AssetHandler(publicConfigHandler)
		case adminModelConfigPrefix, adminModelConfigPrefix + "/{path...}":
			if consoleAuth == nil {
				continue
			}
			activeRoutes[i].handler = adminModelConfigHandler.Handler()
		case publicEndpointsPath:
			activeRoutes[i].handler = publicEndpointsHandler(publicEndpointsFile)
		case runtimeConfigPath:
			activeRoutes[i].handler = runtimeConfigHandler.Handler()
		case modelsConfigPath:
			activeRoutes[i].handler = runtimeConfigHandler.ModelsHandler()
		case authLoginPath:
			activeRoutes[i].handler = http.HandlerFunc(login.login)
		case authCallbackPath:
			activeRoutes[i].handler = http.HandlerFunc(login.callback)
		case feedbackConversationPath:
			activeRoutes[i].handler = feedbackConversationHandler(database, consoleHandler, historyHandler, fileHistoryLoader)
		case authAccountPath:
			endpoint := oauthEndpoint
			if oauthConfig.OAuth.Mock {
				endpoint = ""
			}
			activeRoutes[i].handler = accountProfileHandler(chain, endpoint)
		case publicConfigPath:
			activeRoutes[i].handler = publicConfigHandler.ConfigHandler()
		case publicConfigAssetPath:
			activeRoutes[i].handler = publicConfigHandler.AssetHandler()
		case previewPortsPath, previewPortsPath + "/acquire", previewPortsPath + "/{port}":
			activeRoutes[i].handler = previewControl
		case sandboxPortProxyPath, sandboxPortProxyDeepPath:
			activeRoutes[i].handler = portProxy.Handler()
		case "/metrics":
			activeRoutes[i].handler = metrics.Handler(pythonMetricsURLs...)
		}
	}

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
		if activeRoutes[i].path == "/api/app-channels" {
			activeRoutes[i].handler = http.HandlerFunc(socketGateway.ApplicationTicket)
		}
		if activeRoutes[i].path == "/api/app-channels/connect" {
			activeRoutes[i].handler = socketGateway.ApplicationHandler(appTools)
		}
		if activeRoutes[i].path == "/socket.io" || activeRoutes[i].path == "/socket.io/" {
			activeRoutes[i].handler = socketGateway.Handler()
		}
	}
	defer socketGateway.Close()
	createSession.broadcast = socketGateway.EmitRoom
	packHTTP.notify = socketGateway.EmitRoom
	unitHTTP.broadcast = socketGateway.EmitAll
	packRecordHTTP.notify = socketGateway.EmitRoom
	packEventHTTP.store.SessionReady = func(ctx context.Context, user, sid, name string) {
		_ = socketGateway.EmitRoom(ctx, "session:updated", "user:"+user, map[string]string{"session_id": sid, "pack": name})
	}
	consoleService, consoleErr := sessionconsole.New(database, configuration.Workspace, nodeID, consoleSampler, runnerQueue)
	if consoleErr == nil {
		consoleCtx, cancelConsole := context.WithCancel(ctx)
		go consoleService.Run(consoleCtx)
		defer func() { cancelConsole(); consoleService.Wait() }()
	} else {
		log.Printf("session console unavailable: %v", consoleErr)
	}
	consoleHandler.service = consoleService

	runnerWrites := runner.HistoryWrites{Workspace: configuration.Workspace, Queue: runnerQueue}
	timingSlots := make(chan struct{}, 128)
	socketGateway.ConfigureSession(func(id string) runnerstream.Source {
		return &runnerStreamSource{reader: RunnerLogReader{Workspace: configuration.Workspace, SessionID: id}, db: database, postgres: driver == sessions.PostgreSQL, timing: &streamTimings{writes: runnerWrites, slots: timingSlots}}
	}, runnerStreamAccess(sessionReader), redisOptions)
	socketGateway.ConfigureSubscriptionState(func(ctx context.Context, id string, source runnerstream.Source) (bool, bool, error) {
		var rebuilt bool
		state, err := readRunnerControlState(ctx, configuration.Workspace, func(context.Context, string) (sessions.History, error) {
			history, replaced, err := source.(*runnerStreamSource).RootMetadata()
			rebuilt = replaced
			return history, err
		}, database, driver == sessions.PostgreSQL, runnerStateRequest{SessionID: id})
		return state.Status == "running" && state.RunID != "", rebuilt, err
	})
	wakeChatQueue := func(ctx context.Context, sid string) error {
		return runnerQueue.Client.Publish(ctx, "runner:queue-pending", sid).Err()
	}
	runnerConsumer = WithRunnerQueueSettlement(runnerConsumer, socketGateway.EmitRoom)
	runnerConsumer = withSubagentNotifications(runnerConsumer, wakeChatQueue)
	boardUpdate := func(ctx context.Context, sid, rid string, ended bool) error {
		ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		return runnerQuery.SessionMaintenance(ctx, map[string]any{"operation": "board-refresh", "session_id": sid, "run_id": rid, "ended": ended}, nil)
	}
	runnerConsumer = withBoardExecution(runnerConsumer, wakeChatQueue, boardUpdate)
	runnerConsumer = withSessionTitles(ctx, runnerConsumer, runnerQuery, socketGateway.EmitRoom)
	runnerMux := http.NewServeMux()
	runnerMux.HandleFunc("POST /api/internal/runner/background/{operation}", backgroundHandler.internal)
	payloadStore := payloads.New(database, driver == sessions.PostgreSQL, configuration.Workspace, sandboxports.ResolveHostID())
	defer func() {
		closeCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := payloadStore.Close(closeCtx); err != nil {
			log.Printf("payload store close: %v", err)
		}
	}()
	RegisterPayloadHandlers(runnerMux, payloadStore)
	runnerMux.Handle("POST /api/internal/runner/plugins/{operation}", pluginInternal)
	platformRouter, err := newRunnerPlatformRouter(activeRoutes, retainedWorker, !publicSharingEnabled)
	if err != nil {
		return err
	}
	sessionOwner := func(r *http.Request, sessionID, userID string) bool {
		var owner sql.NullString
		err := database.QueryRowContext(r.Context(), "SELECT user_id FROM sessions WHERE id="+sqlBind(driver == sessions.PostgreSQL, 1), sessionID).Scan(&owner)
		return err == nil && owner.Valid && owner.String == userID
	}
	runnerMux.Handle("POST /api/internal/runner/platform-api", platformAPIHandler(
		platformRouter, consoleAuth, sessionOwner))
	runnerMux.Handle("POST /api/internal/runner/feedback", feedbackRunnerHandler(
		platformRouter, consoleAuth, sessionOwner))
	runnerMux.HandleFunc("POST /api/internal/runner/plugins/publish", pluginInternal.publish)
	runnerFinalizer := NewRunnerFinalizerWithQuery(runnerConsumer, runnerWrites, runnerQuery, backgroundHandler.taskCommand)
	runnerFinalizer.AfterCommit = runnerFinalizationNotifier(runnerConsumer, socketGateway.EmitRoom)
	maintenanceDriver := RegisterRunnerMaintenanceHandlers(runnerMux, runnerConsumer, runnerWrites, runnerFinalizer)
	defer maintenanceDriver.Close()
	historyHandler.useStreamTurns(socketGateway)
	registerRunnerCaseLibrary(runnerMux, configuration.Workspace, sessionReader, historyHandler, workspaceRead, unitHTTP)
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
		readonly:     sessionReader.SubagentReadonly,
		backendToken: func(token string) bool { return backendToken(serviceKey, token) },
		store:        chatqueue.Store{DB: database, Postgres: driver == sessions.PostgreSQL, OnPrepared: confirmPreparedOrigin(originHTTP.store)},
		access:       runnerStreamAccess(sessionReader), broadcast: socketGateway.EmitRoom, workspace: configuration.Workspace,
		control: control, reconcile: runnerConsumer.Consume, license: socketBusinessLicense,
		validateModel: runtimeConfigHandler.inputModelValidator(sessionReader),
		controlHistory: func(ctx context.Context, sid string, history sessions.History) (runnerControlState, error) {
			return readRunnerControlState(ctx, configuration.Workspace, func(context.Context, string) (sessions.History, error) { return history, nil }, database, driver == sessions.PostgreSQL, runnerStateRequest{SessionID: sid})
		},
		command: func(ctx context.Context, sid string, cmd runner.Command) error {
			_, err := runnerQueue.SendCommand(ctx, sid, cmd)
			return err
		},
		notify: wakeChatQueue, boardUpdate: boardUpdate,
	}
	runtime := &chatRuntime{business: queueBusiness, queue: runnerQueue, key: serviceKey, prepare: runnerQuery.PrepareChatInput, selectModelInput: runnerQuery.SelectModel, history: readRoot}
	handlers := queueBusiness.handlers()
	for event, handler := range runtime.handlers() {
		handlers[event] = handler
	}
	socketGateway.ConfigureBusiness(handlers)
	RegisterRunnerHistoryHandlers(runnerMux, runnerWrites, runnerConsumer, maintenanceQuery, func(ctx context.Context, sid string) error {
		return removeChildSessions(ctx, sid, sessionReader, runtime, runnerWrites, runnerConsumer, maintenanceQuery, backgroundHandler)
	})
	runtime.registerInternal(runnerMux)
	registerBoardDispatch(runnerMux, runtime)
	registerBoardCleanup(runnerMux, runtime, runnerWrites, runnerConsumer, maintenanceQuery, backgroundHandler)
	registerSkillRecommendations(runnerMux, sessionReader, chain.users)
	registerRunnerHooks(runnerMux, configuration.Workspace, sessionReader, chain.users, versionResolver, packStore)
	registerSubagentTools(runnerMux, sessionReader, runtime, runnerQuery, backgroundHandler)
	registerRunnerReplay(runnerMux, database, driver == sessions.PostgreSQL, sessionReader, configuration.Workspace, socketGateway.EmitRoom)
	registerRunnerModelChoice(runnerMux, database, driver == sessions.PostgreSQL)
	registerRunnerSessionAccess(runnerMux, database, driver == sessions.PostgreSQL)
	registerRunnerApplicationContext(runnerMux, pluginStore, appTools)
	registerRunnerSessionLimit(runnerMux, userSettingsStore)
	registerRunnerMemory(runnerMux, memory.NewStore(database, driver == sessions.PostgreSQL))
	dispatcher := &queueDispatcher{business: queueBusiness, history: readRoot, prepare: runnerQuery.PrepareQueueInput, queue: runnerQueue, key: serviceKey, ready: maintenanceDriver.ready}
	dispatcher.packSource = packEventStore.SourceForRequest
	packEventHTTP.queue, packEventHTTP.history, packEventHTTP.create, packEventHTTP.notify = queueBusiness.store, readRoot, runnerQuery.EnsurePackSession, queueBusiness.notify
	maintenanceDriver.packEvents = packEventHTTP.run
	maintenanceDriver.dispatch = dispatcher.run
	maintenanceDriver.background = func(ctx context.Context) error {
		return queueBusiness.scanBackground(ctx, backgroundHandler)
	}
	maintenanceDriver.Start(ctx)
	registerRunnerStateHandler(runnerMux, configuration.Workspace, readRoot, database, driver == sessions.PostgreSQL)
	pythonQueries, err := registerRunnerPythonQueries(runnerMux, runnerQuery, retainedWorker, readRoot, packStore)
	if err != nil {
		return err
	}
	internalMux := http.NewServeMux()
	internalMux.Handle("/internal/daemon/", runnerServiceAuth(serviceKey, daemons.internal()))
	internalMux.Handle("/internal/", runnerServiceAuth(serviceKey, pythonQueries))
	internalMux.HandleFunc("/api/internal/plugin-config/state", pluginConfigHTTP.activation)
	internalMux.Handle("/api/internal/session-mcp/", sessionmcp.DiscoveryHandler(appToolConnector(appTools, sessionmcp.HTTPConnector)))
	internalMux.Handle("/api/internal/runner/", runnerServiceAuth(serviceKey, runnerMux))
	internalHandler := loopbackMCPHandler(internalMux)
	publicHandler := accesslog.Middleware(metrics.Middleware(markBackend(gatewayCORS(
		visits.Gateway(
			visitsService,
			subagentWriteGuard(sessionReader, routerWithSessionAdmission(activeRoutes, fallback, !publicSharingEnabled)),
		),
	))))
	// The container uses one loopback listener behind nginx. Development keeps
	// its public listener separate from the 18021 internal listener.
	host, _, _ := net.SplitHostPort(*listen)
	daemonInternalOnListener := *internalListen == "" && net.ParseIP(host).IsLoopback()
	srv := &http.Server{
		Addr:              *listen,
		Handler:           gatewayListenerHandler(internalHandler, publicHandler, daemonInternalOnListener),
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

func sessionHasSolutionIdentity(session sessions.Session) bool {
	identity := strings.TrimSpace(string(session.SolutionIdentity))
	if identity != "" && identity != "null" {
		return true
	}
	return session.SolutionID != nil && strings.TrimSpace(*session.SolutionID) != ""
}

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
		// Nginx error lines can include the full request target and its ticket.
		if strings.HasPrefix(route.path, daemonTransfersPath) {
			if _, err := fmt.Fprintln(os.Stdout, "    error_log /dev/null;"); err != nil {
				return err
			}
		}
		if _, err := fmt.Fprint(os.Stdout, "    include /etc/nginx/blade-agent-proxy.conf;\n}\n"); err != nil {
			return err
		}
	}
	return nil
}

const nginxPythonFallbackVariable = "$blade_agent_python_upstream"

func generateNginxMaps() error {
	methodVariables := make(map[string][]string)
	for _, candidate := range mergedNginxRoutes() {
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
		if strings.ContainsAny(part, `\\^$*+?()[{|`) {
			return "", fmt.Errorf("invalid route segment %q", part)
		}
		b.WriteString(regexp.QuoteMeta(part))
	}
	b.WriteString("/?")
	b.WriteByte('$')
	return b.String(), nil
}
