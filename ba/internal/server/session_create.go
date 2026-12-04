package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/sessioncap"
	"github.com/blade-hq/blade-agent/ba/internal/userhome"
	"github.com/google/uuid"
)

type createSessionHandler struct {
	auth                      *auth.Client
	store                     *createSessionStore
	sessions                  *SessionHandler
	models                    *RuntimeConfigHandler
	homes                     *userhome.Resolver
	sandboxConfigured         bool
	repo                      string
	builtinPlugins            map[string]string
	python                    *serverapi.Client
	broadcast                 func(context.Context, string, string, any) error
	baVersion, sandboxVersion string
}

type createSessionError struct {
	status int
	detail string
}

func (e *createSessionError) Error() string { return e.detail }

func createError(status int, detail string) error {
	return &createSessionError{status, detail}
}

type createSessionIdentity struct {
	SessionID string `json:"session_id"`
	UserID    string `json:"user_id"`
	Token     string `json:"token,omitempty"`
}

func (h *createSessionHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	user, credential, err := h.auth.UserIDWithCredential(ctx, r)
	if err != nil {
		var failure *auth.UpstreamError
		if errors.As(err, &failure) {
			for key, values := range failure.Header {
				for _, value := range values {
					w.Header().Add(key, value)
				}
			}
			if failure.Status == http.StatusTooManyRequests {
				w.Header().Set("Cache-Control", "no-store")
			}
			writeProblem(w, failure.Status, failure.Detail)
		} else {
			writeProblem(w, http.StatusUnauthorized, "Unauthorized")
		}
		return
	}
	if user == "" || sessioncap.SessionID(user) != "" {
		writeProblem(w, http.StatusForbidden, "Anonymous session access denied")
		return
	}
	// Inline Solution assets have their own file and aggregate limits; do not
	// accidentally inherit the much smaller body limit of the /lite endpoint.
	request, err := decodeCreateSession(http.MaxBytesReader(w, r.Body, 512<<20))
	if err != nil {
		writeSessionJSON(w, http.StatusUnprocessableEntity, map[string]any{"detail": []map[string]any{{
			"loc": []string{"body"}, "msg": err.Error(), "type": "value_error",
		}}})
		return
	}
	id, err := h.create(ctx, user, credential.Token, request)
	if err != nil {
		h.writeError(w, err)
		return
	}
	writeSessionJSON(w, http.StatusOK, map[string]string{"session_id": id})
}

func (h *createSessionHandler) writeError(w http.ResponseWriter, err error) {
	var failure *createSessionError
	var internal *serverapi.StatusError
	switch {
	case errors.As(err, &failure):
		writeProblem(w, failure.status, failure.detail)
	case errors.As(err, &internal):
		if internal.Code >= 400 && internal.Code < 500 || internal.Code == 502 || internal.Code == 503 {
			var response map[string]json.RawMessage
			if json.Unmarshal([]byte(internal.Body), &response) == nil && len(response["detail"]) > 0 {
				writeSessionJSON(w, internal.Code, map[string]json.RawMessage{"detail": response["detail"]})
				return
			}
		}
		slog.Warn("session create helper failed", "path", internal.Path, "status", internal.Code)
		writeProblem(w, http.StatusBadGateway, "暂时无法准备会话，请稍后重试")
	default:
		slog.Warn("session creation failed", "error", err)
		writeProblem(w, http.StatusInternalServerError, "Internal Server Error")
	}
}

func (h *createSessionHandler) create(ctx context.Context, user, token string, request createSessionRequest) (id string, err error) {
	session := createdSession{creator: user, owner: user, request: request, baVersion: h.baVersion, sandboxVersion: h.sandboxVersion}
	if request.Anonymous {
		session.id = uuid.NewString()
		session.owner = "anonymous-" + session.id
	} else {
		session.id = time.Now().UTC().Format("2006-0102-1504") + "-" + randomHex(4)
	}

	var occupied bool
	if err := h.store.db.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM sessions WHERE id=$1)", session.id).Scan(&occupied); err != nil {
		return "", err
	}
	if occupied {
		return "", createError(http.StatusConflict, "会话编号已存在，请重试")
	}
	if request.ChatGroupID != nil {
		group := *request.ChatGroupID
		member, err := h.store.groupMember(ctx, h.store.db, group, session.owner)
		if err != nil {
			return "", err
		}
		if !member {
			return "", createError(http.StatusNotFound, "聊天分组不存在")
		}
		if group == "." || group == ".." || strings.ContainsAny(group, "/\\") {
			return "", createError(http.StatusUnprocessableEntity, "Invalid chat group ID")
		}
		session.group = group
	}
	model, err := h.models.resolveCreateModel(ctx, user, token, request)
	if err != nil {
		if isCreateModelSelectionError(err) {
			return "", createError(http.StatusUnprocessableEntity, err.Error())
		}
		var internal *serverapi.StatusError
		if errors.As(err, &internal) {
			return "", err
		}
		return "", createError(http.StatusBadGateway, "模型服务暂时不可用，请稍后重试")
	}
	session.model = model
	if request.Anonymous {
		// Only current-user model providers need the existing PAT authority
		// synchronization before the capability owner is registered.
		needsPAT, err := h.models.createModelNeedsPAT(ctx, model)
		if err != nil {
			return "", err
		}
		if needsPAT {
			err = h.python.CheckAnonymousSessionModel(ctx, struct {
				createSessionIdentity
				Model string `json:"model"`
			}{createSessionIdentity{session.id, user, token}, model})
			if err != nil {
				return "", err
			}
		}
	}
	solution, pythonSolution, err := h.builtinCreation(ctx, session)
	if err != nil {
		return "", err
	}
	session.solution = solution
	activation, connectorIDs, err := h.defaultActivation(ctx, user, request)
	if err != nil {
		var invalid *createSessionError
		if errors.As(err, &invalid) {
			return "", err
		}
		slog.Warn("could not read session plugin defaults", "error", err)
	}
	session.pluginSelection = connectorIDs
	preferences, err := h.models.prefs.Preferences(ctx, session.owner, []string{"memory.enabled", "ui.hide_todo"})
	if err != nil {
		return "", err
	}
	session.memory = !request.Anonymous && preferences["memory.enabled"] != "false"
	if request.MemoryEnabled != nil {
		session.memory = *request.MemoryEnabled
	}
	if preferences["ui.hide_todo"] == "true" && !slices.Contains(session.request.DisableTools, "__blade_pref:hidden_todo") {
		session.request.DisableTools = append(session.request.DisableTools, "__blade_pref:hidden_todo")
	}
	if parent := derefString(request.ParentSessionID); parent != "" {
		session.parentDepth, err = h.store.parentDepth(ctx, session.owner, parent)
		if err != nil {
			return "", err
		}
	}

	var eager []createMCPSource
	for _, source := range request.MCPSources {
		if source.Exposure == "eager" || len(source.EagerTools) != 0 {
			eager = append(eager, source)
		}
	}
	var catalog json.RawMessage
	if len(eager) > 0 {
		catalog, err = h.python.DiscoverEagerSessionMCP(ctx, struct {
			UserID  string            `json:"user_id"`
			Sources []createMCPSource `json:"sources"`
		}{session.owner, eager})
		if err != nil {
			return "", err
		}
	}
	session.home, err = h.resolveCreateHome(ctx, session.owner)
	if err != nil {
		slog.Warn("session owner HOME unavailable", "error", err)
		return "", createError(http.StatusServiceUnavailable, "用户文件目录尚未绑定，请稍后重试")
	}
	cleanup, err := h.store.createLayout(&session, catalog)
	retain := false
	defer func() {
		if !retain && cleanup != nil {
			if cleanupErr := cleanup(); cleanupErr != nil {
				slog.Warn("could not remove failed session files", "session_id", session.id, "error", cleanupErr)
			}
		}
	}()
	if err != nil {
		return "", err
	}
	identity := createSessionIdentity{session.id, session.owner, token}
	if pythonSolution {
		prepareCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 150*time.Second)
		err = h.python.PrepareSessionSolution(prepareCtx, struct {
			createSessionIdentity
			CreatorID string                       `json:"creator_id"`
			Request   createSessionSolutionRequest `json:"request"`
		}{identity, user, request.createSessionSolutionRequest}, &session.solution)
		cancel()
		if err != nil {
			// The helper may still be draining filesystem work after a lost
			// response. No index row was published.
			var response *serverapi.StatusError
			retain = !errors.As(err, &response)
			return "", err
		}
	}
	if err := h.store.writeHistory(ctx, session); err != nil {
		return "", err
	}
	if request.Anonymous {
		if err := h.makeAnonymousRoom(ctx, user); err != nil {
			return "", err
		}
	}
	unknown, err := h.store.publish(ctx, session)
	if err != nil {
		retain = unknown
		if errors.Is(err, errCreateAnonymousLimit) {
			return "", createError(http.StatusConflict, err.Error())
		}
		if errors.Is(err, errCreateGroupChanged) {
			return "", createError(http.StatusUnprocessableEntity, err.Error())
		}
		return "", err
	}
	retain = true
	if session.solution.Init {
		// Once the index commits, complete initialization even if the caller
		// disconnects. Python resolves this very session through the index.
		initCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 150*time.Second)
		err := h.python.InitializeSessionSolution(initCtx, identity)
		cancel()
		if err != nil {
			var failed *serverapi.StatusError
			// An HTTP failure returned by the worker is a completed call.
			// A transport failure leaves the initialization outcome unknown.
			if errors.As(err, &failed) {
				rollbackCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
				if rollbackErr := h.store.removeCreated(rollbackCtx, session.id, session.owner); rollbackErr == nil {
					retain = false
				} else {
					slog.Error("could not roll back committed session", "session_id", session.id, "error", rollbackErr)
				}
				cancel()
			}
			return "", err
		}
	}
	if activation {
		activationCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
		err := h.python.ActivateSessionResources(activationCtx, struct {
			createSessionIdentity
			Enabled  []string `json:"enabled_plugin_ids"`
			Disabled []string `json:"disabled_plugin_ids"`
		}{identity, request.EnabledPlugins, request.DisabledPlugins})
		cancel()
		if err != nil {
			slog.Warn("session plugin activation did not complete", "session_id", session.id)
		}
	}
	h.emitCreated(ctx, session)
	return session.id, nil
}

func (h *createSessionHandler) resolveCreateHome(ctx context.Context, owner string) (string, error) {
	subject := owner
	if sessioncap.SessionID(owner) == "" {
		if h.homes.UsesBladeOS() {
			var err error
			subject, err = resolveBSSSandboxUserID(ctx, h.store.db, h.store.postgres, owner)
			if err != nil {
				return "", err
			}
		} else if h.sandboxConfigured {
			return "", errors.New("用户云电脑需要 Blade OS 用户目录，但 BLADE_SERVICE_OS_URL 未配置")
		}
	}
	home, err := h.homes.Home(ctx, subject)
	if err != nil {
		return "", err
	}
	if h.homes.UsesBladeOS() && sessioncap.SessionID(owner) == "" {
		info, err := os.Stat(home)
		if err != nil {
			return "", err
		}
		if !info.IsDir() {
			return "", fmt.Errorf("user HOME is not a directory: %s", home)
		}
	} else if err := os.MkdirAll(home, 0o700); err != nil {
		return "", err
	}
	return home, nil
}

func (h *createSessionHandler) emitCreated(ctx context.Context, session createdSession) {
	if h.broadcast == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
	defer cancel()
	payload := map[string]any{"session_id": session.id}
	if row, err := h.sessions.reader.Get(ctx, session.id); err == nil && row != nil {
		payload["session"] = h.sessions.sessionPayload(*row, session.owner, false, "", nil)
	}
	if err := h.broadcast(ctx, "session:created", "user:"+session.owner, payload); err != nil {
		slog.Warn("session creation broadcast failed", "session_id", session.id, "error", err)
	}
}

func (h *createSessionHandler) makeAnonymousRoom(ctx context.Context, creator string) error {
	s := h.store
	rows, err := s.db.QueryContext(ctx, `SELECT a.session_id FROM anonymous_sessions a
		JOIN sessions s ON s.id=a.session_id WHERE a.created_by=$1 ORDER BY s.created_at,a.session_id DESC`, creator)
	if err != nil {
		return err
	}
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return err
		}
		ids = append(ids, id)
	}
	err = rows.Err()
	rows.Close()
	if err != nil || len(ids) < 6 {
		return err
	}
	for _, id := range ids {
		if sessioncap.SessionID("anonymous-"+id) != id {
			return fmt.Errorf("invalid anonymous session id %q", id)
		}
		evicted, err := h.evictIdleAnonymous(ctx, id)
		if evicted || err != nil {
			return err
		}
	}
	return createError(http.StatusConflict, "匿名对话已达上限，当前都在运行，请先停止一个后重试")
}

func (h *createSessionHandler) evictIdleAnonymous(ctx context.Context, id string) (bool, error) {
	s := h.store
	writer, err := sessions.OpenPurgeWriter(s.workspace, id)
	if errors.Is(err, sessions.ErrHistoryBusy) || errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	defer writer.Close()
	store := sessions.StorageGovernance{DB: s.db, Activity: s.activity}
	err = store.CheckIdle(ctx, id)
	if errors.Is(err, sessions.ErrHistoryBusy) || errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	owner := "anonymous-" + id
	if h.sandboxConfigured {
		teardownCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
		err := h.python.TeardownAnonymousSessionSandbox(teardownCtx, createSessionIdentity{SessionID: id, UserID: owner})
		cancel()
		if err != nil {
			return false, createError(http.StatusConflict, "旧匿名对话清理未完成，请稍后重试")
		}
	}
	if err := s.removeCreated(context.WithoutCancel(ctx), id, owner); err != nil {
		return false, err
	}
	if err := writer.ClearContents(false); err != nil {
		return true, err
	}
	home, err := h.homes.Home(ctx, owner)
	if err != nil {
		return true, err
	}
	return true, errors.Join(
		os.RemoveAll(filepath.Join(s.workspace, ".resource-meta", id)),
		os.RemoveAll(filepath.Join(home, ".blade", "runtime", id)),
	)
}
