package server

// Read-only session list/detail handlers.
//
// This file deliberately does not register itself in server.go.  The migration
// issues split implementation from cut-over: #2217 supplies a complete,
// independently testable handler and #2218 decides when nginx starts sending
// GET traffic here.

import (
	"bufio"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/diag"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"gopkg.in/yaml.v3"
)

const (
	sessionListPath   = "/api/sessions"
	sessionDetailPath = "/api/sessions/{session_id}"

	defaultSessionPageSize = 20
	// Python validates only that limit >= 1.  Keep the same contract here;
	// imposing a smaller Go-only ceiling would make the two read paths diverge.
	maxSessionPageSize = int(^uint(0) >> 1)
)

var errMetadataNotRegular = errors.New("session metadata is not a regular file")

// Route is the exported, migration-facing route description.  #2218 converts
// these descriptions into the process route table and nginx include; keeping
// the type here lets this implementation remain independent of that cut-over.
type Route struct {
	Path    string
	Methods []string
	Handler http.Handler
}

// SessionHandler serves the two read-only session endpoints.  It implements
// http.Handler so callers may use it directly in tests or compose it with a
// parent router.  The optional workspace argument is the host workspace root
// containing <session-id>/.blade metadata and history files.
type SessionHandler struct {
	reader                   *sessions.Reader
	authClient               *auth.Client
	workspace                string
	projectWorkspaceResolver ProjectWorkspaceResolver
	solutionMetadataResolver SolutionMetadataResolver
	exampleImporter          ExampleImporter
	bizRoleWhitelistResolver BizRoleWhitelistResolver
}

// The Go read handlers are deliberately dependency-injected.  The cut-over
// layer owns the host's Agent Board, Solution registry and example importer;
// keeping those concerns behind callbacks makes this stage testable without
// duplicating Python storage implementations.
type ProjectWorkspaceResolver func(context.Context, string) (string, error)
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
		h.projectWorkspaceResolver = h.reader.ProjectWorkspace
		h.bizRoleWhitelistResolver = h.reader.BizRoleWhitelist
	}
	return h
}

// NewSessionHandlerWithReader is useful to embedders that already selected a
// SQLite/PG reader (and to tests that use a fake database driver).
func NewSessionHandlerWithReader(reader *sessions.Reader, authClient *auth.Client, workspace ...string) *SessionHandler {
	root := ""
	if len(workspace) > 0 {
		root = strings.TrimSpace(workspace[0])
	}
	h := &SessionHandler{reader: reader, authClient: authClient, workspace: root}
	if reader != nil {
		h.projectWorkspaceResolver = reader.ProjectWorkspace
		h.bizRoleWhitelistResolver = reader.BizRoleWhitelist
		h.solutionMetadataResolver = h.defaultSolutionMetadataResolver
	}
	return h
}

// defaultSolutionMetadataResolver reads the shipped builtin manifests when the
// Go process is constructed without an explicit registry adapter.  Cut-over
// wiring may replace this with a live registry callback; keeping a filesystem
// fallback ensures identity-only sessions still project real metadata.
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

func (h *SessionHandler) SetProjectWorkspaceResolver(resolver ProjectWorkspaceResolver) {
	h.projectWorkspaceResolver = resolver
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

// Routes returns the route descriptions consumed by the later cut-over PR.
// The detail path is intentionally a pattern; the current stage's server
// router only supports exact paths and therefore must not be changed here.
func (h *SessionHandler) Routes() []Route {
	return []Route{
		{Path: sessionListPath, Methods: []string{http.MethodGet}, Handler: h},
		{Path: sessionDetailPath, Methods: []string{http.MethodGet}, Handler: h},
	}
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

func (h *SessionHandler) serveList(w http.ResponseWriter, r *http.Request) {
	userID, status, detail, authHeaders := h.authenticate(r)
	if status != 0 {
		auth.CopyErrorHeaders(w, authHeaders, false)
		writeProblem(w, status, detail)
		return
	}
	if h.exampleImporter != nil {
		if err := h.exampleImporter(r.Context(), userID); err != nil {
			writeProblem(w, http.StatusInternalServerError, "failed to import example sessions")
			return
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

	templateRaw, templatePresent := queryValue(r, "template_id_prefix")
	solutionRaw, solutionPresent := queryValue(r, "solution_id")
	registryRaw, _ := queryValue(r, "solution_registry_id")
	searchRaw, _ := queryValue(r, "q")
	chatRaw, chatPresent := queryValue(r, "chat_group_id")
	templatePrefix := optionalQuery(templateRaw, templatePresent)
	solutionID := optionalTrimmedQuery(solutionRaw, solutionPresent)
	registryID := strings.TrimSpace(registryRaw)
	search := strings.TrimSpace(searchRaw)
	chatGroupID := optionalQuery(chatRaw, chatPresent)
	if search != "" && chatPresent {
		writeProblem(w, http.StatusUnprocessableEntity, "q and chat_group_id cannot be combined")
		return
	}
	if search != "" && registryID != "" {
		writeProblem(w, http.StatusUnprocessableEntity, "q and solution_registry_id cannot be combined")
		return
	}
	// Full-text/content search is the next migration slice (#2220).  Returning
	// an explicit status is safer than silently returning title-only results.
	if search != "" {
		writeProblem(w, http.StatusNotImplemented, "q search is implemented by the session search migration (#2220)")
		return
	}

	viewer := userID
	options := sessions.ListOptions{
		ViewerUserID:   &viewer,
		ChatGroupID:    chatGroupID,
		TemplatePrefix: templatePrefix,
		SolutionID:     solutionID,
		Limit:          limit,
		Offset:         offset,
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
	items, err := h.reader.List(ctx, options)
	if err != nil {
		writeReaderError(w, r, "", err)
		return
	}
	total, err := h.reader.Count(ctx, options)
	if err != nil {
		writeReaderError(w, r, "", err)
		return
	}
	payload := make([]map[string]any, 0, len(items))
	for _, item := range items {
		itemPayload, payloadErr := h.sessionPayload(ctx, item, userID, false)
		if payloadErr != nil {
			writeReaderError(w, r, item.ID, payloadErr)
			return
		}
		payload = append(payload, itemPayload)
	}
	writeSessionJSON(w, http.StatusOK, map[string]any{
		"items":  payload,
		"total":  total,
		"limit":  limit,
		"offset": offset,
	})
}

func (h *SessionHandler) serveDetail(w http.ResponseWriter, r *http.Request, id string) {
	userID, status, detail, authHeaders := h.authenticate(r)
	if status != 0 {
		auth.CopyErrorHeaders(w, authHeaders, false)
		writeProblem(w, status, detail)
		return
	}
	ctx := r.Context()
	session, err := h.reader.Get(ctx, id)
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
	payload, payloadErr := h.sessionPayload(ctx, *session, userID, true)
	if payloadErr != nil {
		writeReaderError(w, r, id, payloadErr)
		return
	}
	if err := h.addDetailMetadata(ctx, payload, *session, userID); err != nil {
		writeReaderError(w, r, id, err)
		return
	}
	writeSessionJSON(w, http.StatusOK, payload)
}

func (h *SessionHandler) sessionPayload(ctx context.Context, session sessions.Session, viewerID string, includeEnv bool) (map[string]any, error) {
	isOwner := session.UserID != nil && *session.UserID == viewerID
	solutionID, solutionRef := sessionIdentity(session)
	workspacePath := any(nil)
	if isOwner {
		if h.projectWorkspaceResolver != nil {
			path, err := h.projectWorkspaceResolver(ctx, session.ID)
			if err != nil {
				return nil, err
			}
			if strings.TrimSpace(path) != "" {
				workspacePath = path
			}
		}
		if workspacePath == nil && session.WorkspacePath != nil && *session.WorkspacePath != "" {
			workspacePath = *session.WorkspacePath
		}
		if workspacePath == nil {
			workspacePath = containerWorkspacePath(session.ID)
		}
	}
	runtimeType := "sandbox"
	var daemonID, agentRuntimeID any
	if h.reader != nil {
		if runtime, err := h.reader.GetRuntime(ctx, session.ID); err == nil && runtime != nil {
			if runtime.RuntimeType != "" {
				runtimeType = runtime.RuntimeType
			}
			daemonID, agentRuntimeID = stringPtrAny(runtime.DaemonID), stringPtrAny(runtime.AgentRuntimeID)
		}
	}
	payload := map[string]any{
		"id":               session.ID,
		"intent":           session.Intent,
		"status":           session.Status,
		"created_at":       formatAPITime(session.CreatedAt),
		"updated_at":       formatAPITime(session.UpdatedAt),
		"plan_summary":     stringPtrAny(session.PlanSummary),
		"user_id":          nil,
		"solution_id":      solutionID,
		"solution_ref":     solutionRef,
		"biz_role_id":      stringPtrAny(session.BizRoleID),
		"workspace_id":     stringPtrAny(session.WorkspaceID),
		"workspace_path":   workspacePath,
		"template_id":      stringPtrAny(session.TemplateID),
		"model":            stringPtrAny(session.Model),
		"compaction_ratio": floatPtrAny(session.CompactionRatio),
		"enable_thinking":  h.readEnableThinking(session.ID),
		"shared":           session.Shared,
		"memory_enabled":   session.MemoryEnabled,
		"is_persistent":    boolPtrValue(session.IsPersistent),
		"initiator":        stringPtrAny(session.Initiator),
		"is_headless":      session.IsHeadless,
		"primary_skill_id": stringPtrAny(session.PrimarySkillID),
		"bound_skill_id":   stringPtrAny(session.BoundSkillID),
		"replay_state":     rawJSONValue(session.ReplayState),
		"is_pinned":        session.IsPinned,
		"pinned_at":        timePtrAny(session.PinnedAt),
		"is_example":       session.IsExample,
		"disable_tools":    append([]string(nil), session.DisableTools...),
		"ba_version":       stringPtrAny(session.BAVersion),
		"sandbox_version":  stringPtrAny(session.SandboxVersion),
		"chat_group_id":    stringPtrAny(session.ChatGroupID),
		"runtime_type":     runtimeType,
		"daemon_id":        daemonID,
		"agent_runtime_id": agentRuntimeID,
		"viewer_role":      map[bool]string{true: "owner", false: "viewer"}[isOwner],
	}
	if payload["disable_tools"] == nil {
		payload["disable_tools"] = []string{}
	}
	if isOwner {
		payload["user_id"] = stringPtrAny(session.UserID)
	}
	// Python exposes the owner's allocated sandbox port block on both owner and
	// shared-session projections.  The port pool stores host/container ports as
	// an identical mapping; keep the field absent when no allocation exists.
	if h.reader != nil && session.UserID != nil {
		if ports, err := h.reader.UserPorts(ctx, *session.UserID); err == nil && len(ports) > 0 {
			items := make([]map[string]int, 0, len(ports))
			for _, pair := range ports {
				items = append(items, map[string]int{
					"container_port": pair[0],
					"host_port":      pair[1],
				})
			}
			payload["ports"] = items
		}
	}
	if includeEnv && isOwner {
		payload["env"] = rawJSONValue(session.SessionEnv)
		if payload["env"] == nil {
			payload["env"] = map[string]any{}
		}
	}
	return payload, nil
}

func (h *SessionHandler) addDetailMetadata(ctx context.Context, payload map[string]any, session sessions.Session, viewerID string) error {
	isOwner := session.UserID != nil && *session.UserID == viewerID
	solution, err := h.readSolutionManifestWithError(ctx, session.ID, session, viewerID)
	if err != nil {
		return err
	}
	payload["solution"] = solution
	payload["primary_skill_snapshot"] = h.readSessionJSON(session.ID, "primary-skill.json")
	if isOwner {
		payload["session_setup"] = h.readSessionJSON(session.ID, "session-setup.json")
		effectiveSolution, _ := sessionIdentity(session)
		var preview any = h.readPreviewURL(session.ID)
		if effectiveSolution == "app-dev" && session.UserID != nil {
			// app-dev previews are lease-backed; a legacy preview must never
			// survive after the lease has been released.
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
	entry := h.readSessionHeader(sessionID)
	if entry == nil {
		return nil
	}
	value, ok := entry["enable_thinking"]
	if !ok {
		return nil
	}
	if b, ok := value.(bool); ok {
		return b
	}
	return nil
}

func (h *SessionHandler) readSessionHeader(sessionID string) map[string]any {
	f, err := h.openMetadataFile(sessionID, filepath.Join(".blade", "history", "session.jsonl"))
	if err != nil {
		return nil
	}
	defer f.Close()
	scanner := bufio.NewScanner(io.LimitReader(f, 2*1024*1024))
	scanner.Buffer(make([]byte, 4096), 2*1024*1024)
	for scanner.Scan() {
		var value map[string]any
		if json.Unmarshal(scanner.Bytes(), &value) != nil {
			continue
		}
		if value["kind"] == "session_header" {
			return value
		}
	}
	return nil
}

// openMetadataFile opens a session-owned metadata file relative to a pinned
// workspace descriptor.  Do not split this into Lstat followed by ReadFile:
// the snapshot is writable by project code, so that pair leaves a TOCTOU
// window in which a regular file can be replaced with a symlink.  The sessions
// package uses openat/O_NOFOLLOW on Unix and handle identity checks on Windows.
func (h *SessionHandler) openMetadataFile(sessionID, relative string) (*os.File, error) {
	if h.workspace == "" || validSessionID(sessionID) == "" {
		return nil, os.ErrNotExist
	}
	root, err := filepath.Abs(h.workspace)
	if err != nil {
		return nil, err
	}
	// The workspace itself is selected by the server and may use a host alias
	// such as /var -> /private/var. Canonicalize that trusted root once; every
	// user-controlled component below it is then opened without following links.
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

func (h *SessionHandler) readSolutionManifest(ctx context.Context, sessionID string, session sessions.Session, viewerID string) any {
	value, _ := h.readSolutionManifestWithError(ctx, sessionID, session, viewerID)
	return value
}

func (h *SessionHandler) readSolutionManifestWithError(ctx context.Context, sessionID string, session sessions.Session, viewerID string) (any, error) {
	// Sessions without a Solution do not own a session-solution snapshot. Ignore
	// unrelated filesystem entries under their metadata directory; only inspect
	// and validate the snapshot when the database says this session has one.
	if session.SolutionID == nil && len(session.SolutionIdentity) == 0 {
		return nil, nil
	}
	// Open the snapshot once and keep the descriptor through the read. A
	// preflight Lstat followed by os.ReadFile would allow a project-owned file
	// to be swapped for a symlink between the two syscalls.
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
	// Environment expansion is intentionally limited to user-visible data and
	// preview fields. Names/descriptions/prompts remain literal, matching the
	// Python Solution loader's field scope.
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
	// Resolve the selected role from the complete snapshot before applying the
	// viewer whitelist. The selected role still determines layout/initial message
	// even when it is not visible in the filtered role catalogue.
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
	// Match _solution_to_manifest_subset's stable public fields. Unknown
	// manifest internals (prompts, source paths, secrets) are never projected.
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
	// Probe the entry through the same no-follow descriptor path as the other
	// snapshot files. The layout is only advertised, never read here, but a
	// symlinked entry must not make an outside file appear as a valid layout.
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

// normalizedRoleOptionalString is like normalizedOptionalString except that a
// role's explicit empty string is meaningful: it suppresses the manifest
// greeting rather than inheriting it.
func normalizedRoleOptionalString(value any) any {
	if value == nil {
		return nil
	}
	if s, ok := value.(string); ok {
		return strings.TrimSpace(s)
	}
	return value
}

// optionalRoleValue implements the role inheritance contract while retaining
// an explicitly configured empty string. A missing key and YAML null both
// mean "inherit"; every concrete value, including "", belongs to the role.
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
	// A live registry resolver may cache and reuse its result. Never mutate the
	// callback-owned map while applying a viewer-specific role whitelist, or a
	// restricted viewer's first request would permanently remove roles from
	// subsequent viewers. The projection only changes the top-level roles field,
	// so a shallow top-level copy plus fresh role maps is sufficient.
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
				// A role file is part of the immutable session snapshot. Treat a
				// malformed role exactly like a malformed solution manifest.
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
	// A present-but-empty scalar query parameter is not the same as an omitted
	// one in FastAPI/Starlette; it fails integer validation.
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
	// ``solution_ref_from_external_id`` first recognizes exact builtin names,
	// then ``hub_solution_ref_from_id`` trims surrounding slashes only for Hub
	// coordinates. Preserve that distinction: ``/general_chat/`` is not a
	// builtin identifier and must remain invalid, while ``/org/name/`` is valid.
	raw := strings.TrimSpace(externalID)
	lookup := raw
	if lookup == "default" {
		lookup = "general_chat"
	}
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

// canonicalJSONMarshal matches Python's ensure_ascii=False identity codec while
// retaining Go's deterministic map-key ordering. HTML-sensitive escapes emitted
// by encoding/json are restored because the persisted SQL predicate compares
// the identity string byte-for-byte.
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
	return value.Format("2006-01-02T15:04:05.999999999-07:00")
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

// writeReaderError answers a session reader failure. Every cause other than a
// version conflict collapses into an opaque 500, so the original error is
// reported to diag first — otherwise it leaves no trace anywhere.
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
