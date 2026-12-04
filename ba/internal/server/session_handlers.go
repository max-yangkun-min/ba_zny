package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/diag"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/pack"
	"github.com/blade-hq/blade-agent/ba/internal/runner/plan"
	"github.com/blade-hq/blade-agent/ba/internal/sessioncap"
	"gopkg.in/yaml.v3"
)

const (
	sessionListPath   = "/api/sessions"
	sessionDetailPath = "/api/sessions/{session_id}"

	defaultSessionPageSize = 20
	maxSessionPageSize     = 100
)

var errMetadataNotRegular = errors.New("session metadata is not a regular file")

// SessionHandler serves the two read-only session endpoints.  It implements
// http.Handler so callers may use it directly in tests or compose it with a
// parent router.  The optional workspace argument is the host workspace root
// containing <session-id>/.blade metadata and history files.
type SessionHandler struct {
	packs                    *pack.Store
	reader                   *sessions.Reader
	historyProjection        *sessions.HistoryProjection
	authClient               *auth.Client
	workspace                string
	solutionMetadataResolver SolutionMetadataResolver
	exampleImporter          ExampleImporter
	bizRoleWhitelistResolver BizRoleWhitelistResolver
}

// The Go read handlers are deliberately dependency-injected.  The cut-over
// layer owns the host's Agent Board, Solution registry and example importer;
// keeping those concerns behind callbacks makes this stage testable without
// duplicating Python storage implementations.
type SolutionMetadataResolver func(context.Context, sessions.Session) (map[string]any, error)
type ExampleImporter func(context.Context, string) error
type BizRoleWhitelistResolver func(context.Context, string, string) ([]string, error)

// NewSessionHandler constructs a handler over an already-open database.  Go
// never runs migrations; callers are responsible for opening a database after
// the Python/Alembic schema check has completed.  A variadic workspace keeps
// the constructor convenient for stage-0 tests while accepting the production
// workspace as its third argument.
func NewSessionHandler(database *sql.DB, authClient *auth.Client, workspace ...string) *SessionHandler {
	root := ""
	if len(workspace) > 0 {
		root = strings.TrimSpace(workspace[0])
	}
	h := &SessionHandler{
		reader:     sessions.NewReader(database, detectDriver(database)),
		authClient: authClient,
		workspace:  root,
	}
	h.solutionMetadataResolver = h.defaultSolutionMetadataResolver
	if database != nil {
		h.bizRoleWhitelistResolver = h.reader.BizRoleWhitelist
	}
	return h
}

func (h *SessionHandler) defaultSolutionMetadataResolver(_ context.Context, session sessions.Session) (map[string]any, error) {
	idValue, ref := sessionIdentity(session)
	id, ok := idValue.(string)
	if !ok || id == "" {
		return nil, nil
	}
	source, ok := ref.(map[string]any)
	if !ok || source["source"] != "builtin" {
		return nil, nil
	}
	for _, root := range builtinSolutionRoots() {
		dir := filepath.Join(root, id)
		if info, err := os.Stat(filepath.Join(dir, "solution.yaml")); err != nil || info.IsDir() {
			continue
		}
		data, err := os.ReadFile(filepath.Join(dir, "solution.yaml"))
		if err != nil {
			return nil, err
		}
		var manifest map[string]any
		if err := yaml.Unmarshal(data, &manifest); err != nil {
			return nil, err
		}
		if manifest == nil {
			return nil, nil
		}
		if value, ok := manifest["data"]; ok {
			manifest["data"] = expandEnvironmentValues(value)
		}
		if value, ok := manifest["preview"]; ok {
			manifest["preview"] = expandEnvironmentValues(value)
		}
		if uiData, err := os.ReadFile(filepath.Join(dir, "ui.json")); err == nil {
			var ui any
			if err := json.Unmarshal(uiData, &ui); err != nil {
				return nil, fmt.Errorf("invalid builtin solution ui.json: %w", err)
			}
			manifest["ui_config"] = ui
		} else if !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
		roles := []map[string]any{}
		if raw, ok := manifest["roles"].([]any); ok {
			for _, item := range raw {
				roleID, ok := item.(string)
				if !ok {
					continue
				}
				roleID = strings.TrimSpace(roleID)
				if !validSolutionPart(roleID) {
					continue
				}
				role := map[string]any{}
				if roleData, e := os.ReadFile(filepath.Join(dir, "roles", roleID, "role.yaml")); e == nil {
					if e := yaml.Unmarshal(roleData, &role); e != nil {
						return nil, e
					}
				} else if !errors.Is(e, os.ErrNotExist) {
					return nil, e
				}
				if value, ok := role["preview"]; ok {
					role["preview"] = expandEnvironmentValues(value)
				}
				roleID = strings.TrimSpace(stringOr(role["id"], roleID))
				if !validSolutionPart(roleID) {
					return nil, fmt.Errorf("invalid builtin role id %q", roleID)
				}
				roleName := trimmedStringOr(role["name"], "")
				roleDescription := trimmedStringOr(role["description"], "")
				roleVersion := trimmedStringOr(role["version"], "")
				roleLayout := normalizedLayout(valueOr(role, "layout_type", valueOr(manifest, "layout_type", "default")))
				roleInitial := normalizedRoleOptionalString(optionalRoleValue(role, manifest, "initial_message"))
				roles = append(roles, map[string]any{
					"id": roleID, "name": roleName,
					"description": roleDescription, "version": roleVersion,
					"layout_type": roleLayout, "initial_message": roleInitial,
				})
				entry := roles[len(roles)-1]
				if preview, ok := role["preview"]; ok {
					entry["preview"] = preview
				} else if preview, ok := manifest["preview"]; ok {
					entry["preview"] = preview
				}
			}
		}
		manifestInitial := normalizedOptionalString(valueOr(manifest, "initial_message", nil))
		result := map[string]any{
			"id": trimmedStringOr(manifest["id"], id), "name": trimmedStringOr(manifest["name"], ""),
			"version": trimmedStringOr(manifest["version"], ""), "description": trimmedStringOr(manifest["description"], ""),
			"layout_type": normalizedLayout(valueOr(manifest, "layout_type", "default")), "initial_message": manifestInitial,
			"data": valueOr(manifest, "data", nil), "ui_config": valueOr(manifest, "ui_config", nil), "roles": roles,
		}
		for _, role := range roles {
			if session.BizRoleID == nil || fmt.Sprint(role["id"]) != *session.BizRoleID {
				continue
			}
			result["layout_type"] = normalizedLayout(role["layout_type"])
			if message, ok := role["initial_message"]; ok && message != nil {
				result["initial_message"] = message
			}
			if preview, ok := role["preview"]; ok {
				result["preview"] = preview
			}
			break
		}
		if preview, ok := manifest["preview"]; ok {
			if _, selected := result["preview"]; !selected {
				result["preview"] = preview
			}
		}
		if info, err := os.Stat(filepath.Join(dir, "layout", "index.ts")); err == nil && info.Mode().IsRegular() {
			result["layout"] = map[string]any{"available": true, "source_dir": "layout", "entry": "index.ts", "export": "SolutionLayout"}
		}
		return result, nil
	}
	return nil, nil
}

func builtinSolutionRoots() []string {
	roots := []string{}
	if cwd, err := os.Getwd(); err == nil {
		for dir := cwd; ; dir = filepath.Dir(dir) {
			roots = append(roots, filepath.Join(dir, "host", "src", "blade_agent", "host", "solutions", "builtin"))
			next := filepath.Dir(dir)
			if next == dir {
				break
			}
		}
	}
	roots = append(roots, "/app/host/src/blade_agent/host/solutions/builtin")
	return roots
}

func (h *SessionHandler) SetSolutionMetadataResolver(resolver SolutionMetadataResolver) {
	h.solutionMetadataResolver = resolver
}

func (h *SessionHandler) SetExampleImporter(importer ExampleImporter) {
	h.exampleImporter = importer
}

func (h *SessionHandler) SetBizRoleWhitelistResolver(resolver BizRoleWhitelistResolver) {
	h.bizRoleWhitelistResolver = resolver
}

// ServeHTTP dispatches only the exact list path or one detail path segment.
// Rejecting extra segments is important: /api/sessions/<id>/messages belongs
// to a different migration slice and must not be shadowed by this handler.
func (h *SessionHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	authApplyCORS(w, r)
	if r.Method == http.MethodOptions {
		w.Header().Set("Access-Control-Allow-Methods", "GET, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Blade-Client")
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if h == nil || h.reader == nil {
		writeProblem(w, http.StatusInternalServerError, "session reader is not configured")
		return
	}
	path := strings.TrimSuffix(r.URL.Path, "/")
	if path == sessionListPath {
		if r.Method != http.MethodGet {
			methodNotAllowed(w, http.MethodGet)
			return
		}
		h.serveList(w, r)
		return
	}
	prefix := sessionListPath + "/"
	if strings.HasPrefix(path, prefix) {
		rawID := strings.TrimPrefix(path, prefix)
		if rawID == "" || strings.Contains(rawID, "/") {
			writeProblem(w, http.StatusNotFound, "Session not found")
			return
		}
		id, err := url.PathUnescape(rawID)
		if err != nil || validSessionID(id) == "" {
			writeProblem(w, http.StatusNotFound, "Session not found")
			return
		}
		if r.Method != http.MethodGet {
			methodNotAllowed(w, http.MethodGet)
			return
		}
		h.serveDetail(w, r, id)
		return
	}
	writeProblem(w, http.StatusNotFound, "route not found")
}

func authApplyCORS(w http.ResponseWriter, r *http.Request) {
	if origin := r.Header.Get("Origin"); origin != "" {
		w.Header().Set("Access-Control-Allow-Origin", origin)
		w.Header().Set("Access-Control-Allow-Credentials", "true")
		w.Header().Add("Vary", "Origin")
	}
}

func appOriginToPlatform(r *http.Request) bool {
	originHost := headerHost(r.Header.Get("Origin"))
	if !isConfiguredAppHost(originHost) {
		return false
	}
	return !isConfiguredAppHost(headerHost(r.Host))
}

func headerHost(value string) string {
	raw := strings.TrimSpace(value)
	if raw == "" {
		return ""
	}
	if !strings.Contains(raw, "://") {
		raw = "//" + raw
	}
	u, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	return strings.ToLower(u.Hostname())
}

func isConfiguredAppHost(host string) bool {
	host = strings.TrimSuffix(strings.ToLower(strings.TrimSpace(host)), ".")
	if host == "" {
		return false
	}
	for _, raw := range []string{os.Getenv("BLADE_APP_DOMAIN"), os.Getenv("BLADE_PUBLISHED_APP_DOMAIN")} {
		domain := strings.TrimSuffix(headerHost(raw), ".")
		if domain != "" && strings.HasSuffix(host, "."+domain) {
			return true
		}
	}
	return false
}

func (h *SessionHandler) authenticate(r *http.Request) (string, int, string, http.Header) {
	if id, ok := auth.UserIDFromContext(r.Context()); ok && id != "" {
		return id, 0, "", nil
	}
	if h.authClient == nil {
		return "", http.StatusUnauthorized, http.StatusText(http.StatusUnauthorized), nil
	}
	authRequest := r
	if appOriginToPlatform(r) {
		authRequest = r.Clone(r.Context())
		authRequest.Header = r.Header.Clone()
		authRequest.Header.Del("Cookie")
	}
	id, err := h.authClient.UserID(r.Context(), authRequest)
	if err == nil && id != "" {
		return id, 0, "", nil
	}
	status := http.StatusUnauthorized
	detail := http.StatusText(status)
	var upstream *auth.UpstreamError
	if errors.As(err, &upstream) {
		status = upstream.Status
		if upstream.Detail != "" {
			detail = upstream.Detail
		}
		return "", status, detail, upstream.Header
	}
	return "", status, detail, nil
}

var warnLegacyTemplatePrefix sync.Once

func (h *SessionHandler) serveList(w http.ResponseWriter, r *http.Request) {
	userID, status, detail, authHeaders := h.authenticate(r)
	if status != 0 {
		auth.CopyErrorHeaders(w, authHeaders, false)
		writeProblem(w, status, detail)
		return
	}
	if h.exampleImporter != nil {
		if err := h.exampleImporter(r.Context(), userID); err != nil {
			slog.Warn("failed to import example sessions", "user_id", userID, "error", err)
		}
	}
	limitRaw, limitPresent := queryValue(r, "limit")
	limit, err := parsePageParamValue(limitRaw, limitPresent, "limit", defaultSessionPageSize, 1, maxSessionPageSize)
	if err != nil {
		writeProblem(w, http.StatusUnprocessableEntity, err.Error())
		return
	}
	offsetRaw, offsetPresent := queryValue(r, "offset")
	offset, err := parsePageParamValue(offsetRaw, offsetPresent, "offset", 0, 0, int(^uint(0)>>1))
	if err != nil {
		writeProblem(w, http.StatusUnprocessableEntity, err.Error())
		return
	}

	legacyRaw, legacyPresent := queryValue(r, "template_id_prefix")
	var legacyPrefix *string
	if legacyPresent {
		warnLegacyTemplatePrefix.Do(func() { slog.Warn("Deprecated template_id_prefix; use solution_id or solution_registry_id") })
		if normalized := strings.TrimSpace(legacyRaw); normalized != "" {
			legacyPrefix = &normalized
		}
	}
	solutionRaw, solutionPresent := queryValue(r, "solution_id")
	registryRaw, _ := queryValue(r, "solution_registry_id")
	searchRaw, _ := queryValue(r, "q")
	chatRaw, chatPresent := queryValue(r, "chat_group_id")
	solutionID := optionalTrimmedQuery(solutionRaw, solutionPresent)
	registryID := strings.TrimSpace(registryRaw)
	if legacyPrefix != nil && (solutionPresent || registryID != "") {
		writeProblem(w, http.StatusUnprocessableEntity, "template_id_prefix cannot be combined with Solution filters")
		return
	}
	search := strings.TrimSpace(searchRaw)
	if queryRunes := []rune(search); len(queryRunes) > 200 {
		search = string(queryRunes[:200])
	}
	chatGroupID := optionalQuery(chatRaw, chatPresent)
	if search != "" && chatPresent {
		writeProblem(w, http.StatusUnprocessableEntity, "q and chat_group_id cannot be combined")
		return
	}
	if search != "" && registryID != "" {
		writeProblem(w, http.StatusUnprocessableEntity, "q and solution_registry_id cannot be combined")
		return
	}

	sortOrder := r.URL.Query().Get("sort")
	if sortOrder != "" && sortOrder != "created" && sortOrder != "activity" {
		writeProblem(w, http.StatusUnprocessableEntity, "sort must be created or activity")
		return
	}
	viewer := userID
	options := sessions.ListOptions{
		SortByActivity:       sortOrder == "activity",
		ViewerUserID:         &viewer,
		ChatGroupID:          chatGroupID,
		SolutionID:           solutionID,
		LegacyTemplatePrefix: legacyPrefix,
		Limit:                limit,
		Offset:               offset,
	}
	if registryID != "" {
		identity, err := formalSolutionIdentity(registryID)
		if err != nil {
			writeProblem(w, http.StatusUnprocessableEntity, err.Error())
			return
		}
		options.SolutionID = nil
		options.SolutionIdentityJSON = &identity
	}
	ctx := r.Context()
	var items []sessions.Session
	var matches []sessions.ListSearchMatch
	var total int
	var truncated, indexing bool
	if search != "" {
		result, searchErr := h.reader.SearchList(ctx, search, options)
		err = searchErr
		total, truncated, indexing = result.Total, result.ContentMatchTruncated, result.Indexing
		for _, hit := range result.Hits {
			items = append(items, hit.Session)
			matches = append(matches, hit.Match)
		}
	} else {
		items, err = h.reader.List(ctx, options)
		if err == nil {
			total, err = h.reader.Count(ctx, options)
		}
	}
	if err != nil {
		writeReaderError(w, r, "", err)
		return
	}

	ids := make([]string, 0, len(items))
	for _, item := range items {
		ids = append(ids, item.ID)
	}
	workspaces, err := h.reader.ProjectWorkspaces(ctx, ids)
	if err != nil {
		writeReaderError(w, r, "", err)
		return
	}
	var packNames map[string]string
	if h.packs != nil {
		packNames, err = h.packs.SessionPacks(ctx, userID, ids)
		if err != nil {
			writeReaderError(w, r, "", err)
			return
		}
	}
	var ports [][2]int
	if len(items) > 0 {
		ports, _ = h.reader.UserPorts(ctx, userID)
	}
	payload := make([]map[string]any, 0, len(items))
	for index, item := range items {
		itemPayload := h.sessionPayload(item, userID, false, workspaces[item.ID], ports)
		if name := packNames[item.ID]; name != "" {
			itemPayload["pack"] = name
		}
		if search != "" {
			itemPayload["match"] = matches[index]
		}
		payload = append(payload, itemPayload)
	}
	response := map[string]any{"items": payload, "total": total, "limit": limit, "offset": offset}
	if search != "" {
		response["content_match_truncated"] = truncated
		if indexing {
			response["indexing"] = true
		}
	}
	writeSessionJSON(w, http.StatusOK, response)
}

func (h *SessionHandler) serveDetail(w http.ResponseWriter, r *http.Request, id string) {
	userID, status, detail, authHeaders := h.authenticate(r)
	if status != 0 {
		auth.CopyErrorHeaders(w, authHeaders, false)
		writeProblem(w, status, detail)
		return
	}
	ctx := r.Context()
	session, unlock, err := h.reader.GetConfigurationSnapshot(ctx, h.workspace, id)
	if unlock != nil {
		defer unlock()
	}
	if err != nil {
		writeReaderError(w, r, id, err)
		return
	}
	if session == nil {
		writeProblem(w, http.StatusNotFound, "Session not found")
		return
	}
	readable, err := h.reader.Readable(ctx, id, userID)
	if err != nil {
		writeReaderError(w, r, id, err)
		return
	}
	if !readable {
		writeProblem(w, http.StatusForbidden, "Access denied")
		return
	}
	var projectWorkspace string
	var ports [][2]int
	if session.UserID != nil {
		if *session.UserID == userID {
			projectWorkspace, err = h.reader.ProjectWorkspace(ctx, session.ID)
			if err != nil {
				writeReaderError(w, r, id, err)
				return
			}
		}
		ports, _ = h.reader.UserPorts(ctx, *session.UserID)
	}
	payload := h.sessionPayload(*session, userID, true, projectWorkspace, ports)
	if session.UserID != nil && *session.UserID == userID {
		if h.packs != nil {
			packNames, err := h.packs.SessionPacks(ctx, userID, []string{id})
			if err != nil {
				writeReaderError(w, r, id, err)
				return
			}
			if name := packNames[id]; name != "" {
				payload["pack"] = name
			}
		}
		tip, latest, readErr := h.historyProjection.ActivePlan(ctx, h.workspace, id)
		if ctx.Err() != nil {
			return
		}
		if readErr == nil {
			var records []sessions.Entry
			if latest != nil {
				records = []sessions.Entry{*latest}
			}
			payload["active_plan"] = plan.ActivePlanFromRecords(records)
			payload["active_branch_tip"] = tip
		}
	}
	if err := h.addDetailMetadata(ctx, payload, *session, userID); err != nil {
		writeReaderError(w, r, id, err)
		return
	}
	taskID, err := h.reader.ScheduledTaskID(ctx, id)
	if err != nil {
		writeReaderError(w, r, id, err)
		return
	}
	if taskID != "" {
		payload["scheduled_task_id"] = taskID
	}
	writeSessionJSON(w, http.StatusOK, payload)
}

func (h *SessionHandler) sessionStatus(session sessions.Session) string {
	if session.Status != "waiting_for_input" || h.workspace == "" {
		return session.Status
	}
	history, err := sessions.ReadRootMetadataAt(h.workspace, session.ID)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return session.Status
	}
	return publicWaitingStatus(history, session.ReplayState)
}

// A persisted wait can outlive its question, particularly in pre-Go history.
func publicWaitingStatus(history sessions.History, replay json.RawMessage) string {
	control := sessions.ActiveBusinessRun(history)
	var runID, status string
	var seq uint64
	if control != nil {
		_ = json.Unmarshal(control.Extra["run_id"], &runID)
		status, seq = sessions.BusinessRunStatus(*control), control.LogSeq
	}
	if replayOwnsState(history, "waiting_for_input", sql.NullString{String: string(replay), Valid: len(replay) != 0}, runID, status, seq) ||
		status == "waiting_for_input" && len(sessions.ActiveQuestions(history)) > 0 {
		return "waiting_for_input"
	}
	switch status {
	case "running", "interrupted", "failed":
		return status
	default:
		return "completed"
	}
}

func (h *SessionHandler) sessionPayload(session sessions.Session, viewerID string, includeEnv bool, projectWorkspace string, ports [][2]int) map[string]any {
	isOwner := session.UserID != nil && *session.UserID == viewerID
	solutionID, solutionRef := sessionIdentity(session)
	workspacePath := any(nil)
	if isOwner {
		switch {
		case strings.TrimSpace(projectWorkspace) != "":
			workspacePath = projectWorkspace
		case session.WorkspacePath != nil && *session.WorkspacePath != "":
			workspacePath = *session.WorkspacePath
		default:
			workspacePath = containerWorkspacePath(session.ID)
		}
	}
	payload := map[string]any{
		"id":               session.ID,
		"intent":           session.Intent,
		"status":           h.sessionStatus(session),
		"created_at":       formatAPITime(session.CreatedAt),
		"updated_at":       formatAPITime(session.UpdatedAt),
		"plan_summary":     stringPtrAny(session.PlanSummary),
		"user_id":          nil,
		"template_id":      nil,
		"solution_id":      solutionID,
		"solution_ref":     solutionRef,
		"biz_role_id":      stringPtrAny(session.BizRoleID),
		"workspace_id":     stringPtrAny(session.WorkspaceID),
		"workspace_path":   workspacePath,
		"model":            stringPtrAny(session.Model),
		"compaction_ratio": floatPtrAny(session.CompactionRatio),
		"enable_thinking":  nil,
		"shared":           session.Shared,
		"memory_enabled":   session.MemoryEnabled,
		"is_persistent":    boolPtrValue(session.IsPersistent),
		"initiator":        stringPtrAny(session.Initiator),
		"is_headless":      session.IsHeadless,
		"replay_state":     rawJSONValue(session.ReplayState),
		"is_pinned":        session.IsPinned,
		"pinned_at":        timePtrAny(session.PinnedAt),
		"is_example":       session.IsExample,
		"disable_tools":    append([]string{}, session.DisableTools...),
		"ba_version":       stringPtrAny(session.BAVersion),
		"sandbox_version":  stringPtrAny(session.SandboxVersion),
		"chat_group_id":    stringPtrAny(session.ChatGroupID),
		// The client shows lite sessions differently: they cannot run commands,
		// so offering the same workspace and terminal affordances would promise
		// something the session will refuse to do.
		"runtime_kind": session.RuntimeKind,
		"viewer_role":  map[bool]string{true: "owner", false: "viewer"}[isOwner],
	}
	if session.UserID != nil && sessioncap.SessionID(*session.UserID) != "" {
		payload["anonymous"] = true
	}
	if payload["disable_tools"] == nil {
		payload["disable_tools"] = []string{}
	}
	if session.ParentSessionID != nil {
		payload["parent_session_id"] = session.ParentSessionID
		payload["subagent_name"] = session.SubagentName
		payload["subagent_readonly"] = session.SubagentReadonly
	}
	if isOwner {
		payload["user_id"] = stringPtrAny(session.UserID)
	}
	if len(ports) > 0 {
		items := make([]map[string]int, 0, len(ports))
		for _, pair := range ports {
			items = append(items, map[string]int{
				"container_port": pair[0],
				"host_port":      pair[1],
			})
		}
		payload["ports"] = items
	}
	if includeEnv && isOwner && !(session.UserID != nil && sessioncap.SessionID(*session.UserID) != "") {
		payload["env"] = rawJSONValue(session.SessionEnv)
		if payload["env"] == nil {
			payload["env"] = map[string]any{}
		}
	}
	return payload
}

func (h *SessionHandler) addDetailMetadata(ctx context.Context, payload map[string]any, session sessions.Session, viewerID string) error {
	payload["enable_thinking"] = h.readEnableThinking(session.ID)
	isOwner := session.UserID != nil && *session.UserID == viewerID
	solution, err := h.readSolutionManifestWithError(ctx, session.ID, session, viewerID)
	if err != nil {
		return err
	}
	payload["solution"] = solution
	if isOwner {
		payload["session_setup"] = h.readSessionJSON(session.ID, "session-setup.json")
		effectiveSolution, _ := sessionIdentity(session)
		var preview any = h.readPreviewURL(session.ID)
		if effectiveSolution == "app-dev" && session.UserID != nil {
			preview = nil
			if p, e := h.reader.AppDevPreview(ctx, session.ID, *session.UserID); e != nil {
				return e
			} else if p != "" {
				preview = p
			}
		}
		payload["preview_url"] = preview
	} else {
		payload["session_setup"] = nil
		preview := any(nil)
		effectiveSolution, _ := sessionIdentity(session)
		if effectiveSolution == "app-dev" && session.UserID != nil {
			if p, e := h.reader.AppDevPreview(ctx, session.ID, *session.UserID); e != nil {
				return e
			} else if p != "" {
				preview = p
			}
		}
		payload["preview_url"] = preview
	}
	return nil
}

func (h *SessionHandler) readEnableThinking(sessionID string) any {
	return sessions.ReadEnableThinking(h.workspace, sessionID)
}

func (h *SessionHandler) openMetadataFile(sessionID, relative string) (*os.File, error) {
	if h.workspace == "" || validSessionID(sessionID) == "" {
		return nil, os.ErrNotExist
	}
	root, err := filepath.Abs(h.workspace)
	if err != nil {
		return nil, err
	}
	root, err = filepath.EvalSymlinks(root)
	if err != nil {
		return nil, err
	}
	path := filepath.Join(sessionID, relative)
	file, err := sessions.OpenRegularNoFollow(root, path)
	if errors.Is(err, sessions.ErrSymlink) || errors.Is(err, sessions.ErrNotRegular) {
		return nil, fmt.Errorf("%w: %s", errMetadataNotRegular, filepath.Join(root, path))
	}
	return file, err
}

func (h *SessionHandler) readSessionJSON(sessionID, name string) any {
	file, err := h.openMetadataFile(sessionID, filepath.Join(".blade", name))
	if err != nil {
		return nil
	}
	defer file.Close()
	data, err := io.ReadAll(file)
	if err != nil {
		return nil
	}
	return rawJSONValue(json.RawMessage(data))
}

func (h *SessionHandler) readPreviewURL(sessionID string) any {
	value := h.readSessionJSON(sessionID, "preview.json")
	if object, ok := value.(map[string]any); ok {
		if urlValue, ok := object["url"].(string); ok && urlValue != "" {
			return urlValue
		}
	}
	return nil
}

func (h *SessionHandler) readSolutionManifestWithError(ctx context.Context, sessionID string, session sessions.Session, viewerID string) (any, error) {
	if session.SolutionID == nil && len(session.SolutionIdentity) == 0 {
		return nil, nil
	}
	snapshotRelative := filepath.Join(".blade", "session-solution", "solution.yaml")
	snapshotFile, snapshotErr := h.openMetadataFile(sessionID, snapshotRelative)
	snapshotExists := snapshotErr == nil
	if snapshotErr != nil && !errors.Is(snapshotErr, os.ErrNotExist) {
		if errors.Is(snapshotErr, errMetadataNotRegular) {
			return nil, fmt.Errorf("invalid solution snapshot: %w", snapshotErr)
		}
		return nil, snapshotErr
	}
	if h.solutionMetadataResolver != nil && !snapshotExists {
		metadata, err := h.solutionMetadataResolver(ctx, session)
		if err != nil {
			return nil, err
		}
		if metadata != nil {
			return h.filterSolutionMetadata(ctx, metadata, session, viewerID)
		}
	}
	if !snapshotExists {
		return nil, nil
	}
	defer snapshotFile.Close()
	data, err := io.ReadAll(snapshotFile)
	if err != nil {
		if hasExplicitBuiltinSource(session) && session.SolutionID != nil {
			id := *session.SolutionID
			for _, builtin := range []string{"general_chat", "app-dev", "skill_editor", "elite-design", "night_build", "smart_bid", "solution_generate"} {
				if id == builtin {
					return map[string]any{"id": id, "name": id, "layout_type": "default", "roles": []map[string]any{}}, nil
				}
			}
		}
		return nil, nil
	}
	var manifest map[string]any
	if err := yaml.Unmarshal(data, &manifest); err != nil {
		return nil, fmt.Errorf("invalid solution snapshot: %w", err)
	}
	if manifest == nil {
		return nil, fmt.Errorf("invalid solution snapshot: empty manifest")
	}
	if value, ok := manifest["data"]; ok {
		manifest["data"] = expandEnvironmentValues(value)
	}
	if value, ok := manifest["preview"]; ok {
		manifest["preview"] = expandEnvironmentValues(value)
	}
	if uiDataFile, e := h.openMetadataFile(sessionID, filepath.Join(".blade", "session-solution", "ui.json")); e == nil {
		uiData, readErr := io.ReadAll(uiDataFile)
		closeErr := uiDataFile.Close()
		if readErr != nil {
			return nil, readErr
		}
		if closeErr != nil {
			return nil, closeErr
		}
		var ui any
		if e := json.Unmarshal(uiData, &ui); e != nil {
			return nil, fmt.Errorf("invalid solution ui.json: %w", e)
		}
		manifest["ui_config"] = ui
	} else if !errors.Is(e, os.ErrNotExist) {
		return nil, e
	}
	roles, err := h.readSolutionRoles(sessionID, manifest)
	if err != nil {
		return nil, err
	}
	var selected map[string]any
	if session.BizRoleID != nil {
		for _, role := range roles {
			if role["id"] == *session.BizRoleID {
				selected = role
				break
			}
		}
	}
	if h.bizRoleWhitelistResolver != nil {
		solutionID, _ := sessionIdentity(session)
		if scope, ok := solutionID.(string); ok && scope != "" && viewerID != "" {
			if allowed, err := h.bizRoleWhitelistResolver(ctx, viewerID, scope); err != nil {
				return nil, err
			} else if allowed != nil {
				set := make(map[string]struct{}, len(allowed))
				for _, id := range allowed {
					set[id] = struct{}{}
				}
				filtered := roles[:0]
				for _, role := range roles {
					if _, ok := set[fmt.Sprint(role["id"])]; ok {
						filtered = append(filtered, role)
					}
				}
				roles = filtered
			}
		}
	}
	layoutType := normalizedLayout(valueOr(manifest, "layout_type", "default"))
	initialMessage := valueOr(manifest, "initial_message", nil)
	preview, hasPreview := manifest["preview"]
	if selected != nil {
		if value, ok := selected["layout_type"]; ok && value != nil && value != "" {
			layoutType = normalizedLayout(value)
		}
		if value, ok := selected["initial_message"]; ok && value != nil {
			initialMessage = value
		}
		if value, ok := selected["preview"]; ok && value != nil {
			preview, hasPreview = value, true
		}
	}
	result := map[string]any{
		"id":              valueOr(manifest, "id", derefString(session.SolutionID)),
		"name":            valueOr(manifest, "name", ""),
		"version":         valueOr(manifest, "version", ""),
		"description":     valueOr(manifest, "description", ""),
		"layout_type":     layoutType,
		"initial_message": initialMessage,
		"data":            valueOr(manifest, "data", nil),
		"ui_config":       valueOr(manifest, "ui_config", nil),
		"roles":           roles,
	}
	if hasPreview {
		result["preview"] = preview
	}
	if entry, err := h.openMetadataFile(sessionID, filepath.Join(".blade", "session-solution", "layout", "index.ts")); err == nil {
		_ = entry.Close()
		result["layout"] = map[string]any{
			"available": true, "source_dir": "layout", "entry": "index.ts", "export": "SolutionLayout",
		}
	}
	return result, nil
}

func hasExplicitBuiltinSource(session sessions.Session) bool {
	if len(session.SolutionIdentity) == 0 {
		return false
	}
	var identity struct {
		SourceRef map[string]any `json:"source_ref"`
	}
	if json.Unmarshal(session.SolutionIdentity, &identity) != nil || identity.SourceRef == nil {
		return false
	}
	return identity.SourceRef["source"] == "builtin"
}

func blankOptionalString(value any) bool {
	s, ok := value.(string)
	return ok && strings.TrimSpace(s) == ""
}

func normalizedOptionalString(value any) any {
	if value == nil {
		return nil
	}
	s, ok := value.(string)
	if !ok {
		return value
	}
	s = strings.TrimSpace(s)
	if s == "" {
		return nil
	}
	return s
}

func normalizedRoleOptionalString(value any) any {
	if value == nil {
		return nil
	}
	if s, ok := value.(string); ok {
		return strings.TrimSpace(s)
	}
	return value
}

func optionalRoleValue(role, manifest map[string]any, key string) any {
	if value, ok := role[key]; ok && value != nil {
		return value
	}
	return valueOr(manifest, key, nil)
}

func trimmedStringOr(value any, fallback string) string {
	if s, ok := value.(string); ok {
		return strings.TrimSpace(s)
	}
	return fallback
}

func stringOr(value any, fallback string) string {
	if s, ok := value.(string); ok {
		return s
	}
	return fallback
}

func normalizedLayout(value any) any {
	if s, ok := value.(string); ok {
		layout := strings.TrimSpace(s)
		if fallback, removed := fallbackRemovedLayout(layout); removed {
			warnRemovedLayoutOnce(layout)
			return fallback
		}
		return layout
	}
	return value
}

func (h *SessionHandler) filterSolutionMetadata(ctx context.Context, metadata map[string]any, session sessions.Session, viewerID string) (map[string]any, error) {
	projected := make(map[string]any, len(metadata))
	for key, value := range metadata {
		projected[key] = value
	}
	if h.bizRoleWhitelistResolver == nil || viewerID == "" {
		return projected, nil
	}
	solutionID, _ := sessionIdentity(session)
	scope, ok := solutionID.(string)
	if !ok || scope == "" {
		return projected, nil
	}
	allowed, err := h.bizRoleWhitelistResolver(ctx, viewerID, scope)
	if err != nil {
		return nil, err
	}
	if allowed == nil {
		return projected, nil
	}
	set := make(map[string]struct{}, len(allowed))
	for _, id := range allowed {
		set[id] = struct{}{}
	}
	raw, ok := projected["roles"].([]map[string]any)
	if !ok {
		if generic, ok := projected["roles"].([]any); ok {
			raw = make([]map[string]any, 0, len(generic))
			for _, item := range generic {
				if role, ok := item.(map[string]any); ok {
					clone := make(map[string]any, len(role))
					for key, value := range role {
						clone[key] = value
					}
					raw = append(raw, clone)
				}
			}
		} else {
			return projected, nil
		}
	}
	filtered := make([]map[string]any, 0, len(raw))
	for _, role := range raw {
		if _, ok := set[fmt.Sprint(role["id"])]; ok {
			filtered = append(filtered, role)
		}
	}
	projected["roles"] = filtered
	return projected, nil
}

func expandEnvironmentValues(value any) any {
	switch v := value.(type) {
	case string:
		re := regexp.MustCompile(`\$[A-Za-z_][A-Za-z0-9_]*|\$\{[A-Za-z_][A-Za-z0-9_]*\}`)
		return re.ReplaceAllStringFunc(v, func(token string) string {
			key := strings.TrimPrefix(token, "$")
			key = strings.TrimPrefix(strings.TrimSuffix(key, "}"), "{")
			if value, ok := os.LookupEnv(key); ok {
				return value
			}
			return token
		})
	case map[string]any:
		for key, item := range v {
			v[key] = expandEnvironmentValues(item)
		}
	case []any:
		for i, item := range v {
			v[i] = expandEnvironmentValues(item)
		}
	}
	return value
}

func (h *SessionHandler) readSolutionRoles(sessionID string, manifest map[string]any) ([]map[string]any, error) {
	raw, ok := manifest["roles"].([]any)
	if !ok {
		return []map[string]any{}, nil
	}
	roles := make([]map[string]any, 0, len(raw))
	for _, item := range raw {
		id, ok := item.(string)
		if !ok {
			continue
		}
		id = strings.TrimSpace(id)
		if !validSolutionPart(id) {
			continue
		}
		var role map[string]any
		if dataFile, err := h.openMetadataFile(sessionID, filepath.Join(".blade", "session-solution", "roles", id, "role.yaml")); err == nil {
			data, readErr := io.ReadAll(dataFile)
			closeErr := dataFile.Close()
			if readErr != nil {
				return nil, readErr
			}
			if closeErr != nil {
				return nil, closeErr
			}
			if err := yaml.Unmarshal(data, &role); err != nil {
				return nil, fmt.Errorf("invalid role snapshot %q: %w", id, err)
			}
		} else if !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
		if role == nil {
			role = map[string]any{}
		}
		if value, ok := role["preview"]; ok {
			role["preview"] = expandEnvironmentValues(value)
		}
		roleID := strings.TrimSpace(stringOr(role["id"], id))
		if !validSolutionPart(roleID) {
			continue
		}
		layoutValue := valueOr(role, "layout_type", nil)
		if layoutValue == nil || blankOptionalString(layoutValue) {
			layoutValue = valueOr(manifest, "layout_type", "default")
		}
		layoutType := normalizedLayout(layoutValue)
		initialMessage := normalizedRoleOptionalString(optionalRoleValue(role, manifest, "initial_message"))
		entry := map[string]any{
			"id":              roleID,
			"name":            trimmedStringOr(role["name"], ""),
			"description":     trimmedStringOr(role["description"], ""),
			"version":         trimmedStringOr(role["version"], ""),
			"layout_type":     layoutType,
			"initial_message": initialMessage,
		}
		if preview, ok := role["preview"]; ok && preview != nil {
			entry["preview"] = preview
		} else if preview, ok := manifest["preview"]; ok && preview != nil {
			entry["preview"] = preview
		}
		roles = append(roles, entry)
	}
	return roles, nil
}

func detectDriver(database *sql.DB) sessions.Driver {
	if database == nil || database.Driver() == nil {
		return sessions.SQLite
	}
	name := strings.ToLower(fmt.Sprintf("%T", database.Driver()))
	// pgx's database/sql adapter is named ``*stdlib.Driver`` (not ``*pgx.Driver``),
	// so checking only the concrete type's package would silently select SQLite
	// placeholders for a real PostgreSQL connection.  Keep the explicit checks
	// for wrapped/custom drivers whose type names retain pgx/postgres as well.
	if strings.Contains(name, "stdlib.driver") || strings.Contains(name, "pgx") || strings.Contains(name, "postgres") {
		return sessions.PostgreSQL
	}
	return sessions.SQLite
}

func parsePageParam(raw, name string, defaultValue, minValue, maxValue int) (int, error) {
	if raw == "" {
		return defaultValue, nil
	}
	value, err := strconv.Atoi(raw)
	if err != nil || value < minValue || value > maxValue {
		if name == "limit" {
			return 0, fmt.Errorf("%s must be between %d and %d", name, minValue, maxValue)
		}
		return 0, fmt.Errorf("%s must be greater than or equal to %d", name, minValue)
	}
	return value, nil
}

func parsePageParamValue(raw string, present bool, name string, defaultValue, minValue, maxValue int) (int, error) {
	if !present {
		return defaultValue, nil
	}
	if raw == "" {
		if name == "limit" {
			return 0, fmt.Errorf("%s must be between %d and %d", name, minValue, maxValue)
		}
		return 0, fmt.Errorf("%s must be greater than or equal to %d", name, minValue)
	}
	return parsePageParam(raw, name, defaultValue, minValue, maxValue)
}

func optionalQuery(value string, present bool) *string {
	if !present {
		return nil
	}
	return &value
}

func optionalTrimmedQuery(value string, present bool) *string {
	if !present {
		return nil
	}
	value = strings.TrimSpace(value)
	if value == "" {
		return nil
	}
	return &value
}

func formalSolutionIdentity(externalID string) (string, error) {
	raw := strings.TrimSpace(externalID)
	lookup := raw
	builtins := map[string]bool{
		"app-dev": true, "elite-design": true, "general_chat": true,
		"night_build": true, "skill_editor": true, "smart_bid": true,
		"solution_generate": true,
	}
	var source any
	if builtins[lookup] {
		raw = lookup
		source = map[string]any{"name": raw, "source": "builtin"}
	} else {
		raw = strings.Trim(raw, "/")
		parts := strings.Split(raw, "/")
		if len(parts) != 2 || !validSolutionPart(parts[0]) || !validSolutionPart(parts[1]) {
			return "", fmt.Errorf("%q 不是有效的已发布 Solution 坐标。请使用完整的 '组织/名称'，或通过 SDK 上传临时 Solution 文件", externalID)
		}
		source = map[string]any{"name": parts[1], "org": parts[0], "source": "hub"}
	}
	identity, err := canonicalJSONMarshal(map[string]any{"solution_id": raw, "source_ref": source})
	return string(identity), err
}

func canonicalJSONMarshal(value any) ([]byte, error) {
	return sessions.CanonicalJSONMarshal(value)
}

func validSolutionPart(value string) bool {
	if value == "" || value != strings.TrimSpace(value) || value == "." || value == ".." || strings.ContainsAny(value, `/\\`) || strings.ContainsRune(value, 0) {
		return false
	}
	for _, r := range value {
		if r < 0x20 || r == 0x7f {
			return false
		}
	}
	return true
}

func sessionIdentity(session sessions.Session) (any, any) {
	if len(session.SolutionIdentity) != 0 {
		var identity struct {
			SolutionID string         `json:"solution_id"`
			SourceRef  map[string]any `json:"source_ref"`
		}
		if json.Unmarshal(session.SolutionIdentity, &identity) == nil && identity.SolutionID != "" {
			var ref any
			if identity.SourceRef != nil {
				ref = identity.SourceRef
			}
			return identity.SolutionID, ref
		}
	}
	if session.SolutionID == nil || strings.TrimSpace(*session.SolutionID) == "" {
		return nil, nil
	}
	id := strings.TrimSpace(*session.SolutionID)
	builtins := map[string]bool{"app-dev": true, "elite-design": true, "general_chat": true, "night_build": true, "skill_editor": true, "smart_bid": true, "solution_generate": true}
	if builtins[id] {
		return id, map[string]any{"name": id, "source": "builtin"}
	}
	return id, nil
}

func containerWorkspacePath(id string) string {
	return "/root/智能助手工作空间/" + id
}

func formatAPITime(value interface{ Format(string) string }) string {
	if value.Format(".999999999") != "" {
		return value.Format("2006-01-02T15:04:05.000000-07:00")
	}
	return value.Format("2006-01-02T15:04:05-07:00")
}

func stringPtrAny(value *string) any {
	if value == nil {
		return nil
	}
	return *value
}

func timePtrAny(value *time.Time) any {
	if value == nil {
		return nil
	}
	return formatAPITime(value)
}

func floatPtrAny(value *float64) any {
	if value == nil {
		return nil
	}
	return *value
}

func derefString(value *string) string {
	if value == nil {
		return ""
	}
	return *value
}

func valueOr(values map[string]any, key string, fallback any) any {
	if value, ok := values[key]; ok {
		return value
	}
	return fallback
}

func writeReaderError(w http.ResponseWriter, r *http.Request, sessionID string, err error) {
	if errors.Is(err, sessions.ErrWorkspaceVersionTooNew) {
		writeProblem(w, http.StatusConflict, err.Error())
		return
	}
	diag.Report("session_reader", err, diag.FromRequest(r, sessionID))
	writeProblem(w, http.StatusInternalServerError, "Internal Server Error")
}

func writeProblem(w http.ResponseWriter, status int, detail string) {
	writeSessionJSON(w, status, map[string]string{"detail": detail})
}

func writeSessionJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}
