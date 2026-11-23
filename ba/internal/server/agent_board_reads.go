package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/agentboard"
)

// Agent Board read routes. These were served by Python until this slice; the
// handler owns authentication, project membership and the exact JSON shape, and
// calls no Python endpoint. Writes still live in Python.
const (
	agentBoardProjectsPath        = "/api/agent-board/projects"
	agentBoardFavoritesPath       = "/api/agent-board/projects/favorites"
	agentBoardProjectPath         = "/api/agent-board/projects/{project_id}"
	agentBoardProjectSessionsPath = "/api/agent-board/projects/{project_id}/sessions"
	agentBoardTasksPath           = agentBoardProjectPath + "/board-tasks"
	agentBoardTaskPath            = agentBoardTasksPath + "/{task_id}"
	agentBoardMembersPath         = "/api/agent-board/projects/{project_id}/members"
	agentBoardFavoritePath        = "/api/agent-board/projects/{project_id}/favorite"
	agentBoardDraftsPath          = "/api/agent-board/drafts"
)

type AgentBoardReadHandler struct {
	store *agentboard.Store
	auth  *auth.Client
}

func NewAgentBoardReadHandler(store *agentboard.Store, authClient *auth.Client) *AgentBoardReadHandler {
	return &AgentBoardReadHandler{store: store, auth: authClient}
}

// ListProjects serves GET /api/agent-board/projects.
//
// Response is one array, not an object: the web client reads it directly and
// the Python route returned a bare list. owner_username and
// owner_display_name are added on every row, present-but-null when the owner
// user row is missing — matching {"owner_username": null} rather than dropping
// the key.
func (h *AgentBoardReadHandler) ListProjects() http.Handler {
	return h.withUser(func(w http.ResponseWriter, r *http.Request, userID string) {
		projects, err := h.store.ListForMember(r.Context(), userID)
		if err != nil {
			writeJSONError(w, http.StatusServiceUnavailable, "agent board storage is unavailable")
			return
		}
		ownerIDs := make([]string, 0, len(projects))
		for _, project := range projects {
			ownerIDs = append(ownerIDs, project.UserID)
		}
		users, err := h.store.LookupUsers(r.Context(), ownerIDs)
		if err != nil {
			writeJSONError(w, http.StatusServiceUnavailable, "agent board storage is unavailable")
			return
		}
		for i := range projects {
			// The keys are always present: the Python route assigned both
			// attributes unconditionally, so a missing user row renders as
			// null rather than dropping the field.
			owner, ok := users[projects[i].UserID]
			if !ok {
				continue
			}
			username := owner.Username
			projects[i].OwnerUsername = &username
			if owner.DisplayName.Valid {
				displayName := owner.DisplayName.String
				projects[i].OwnerDisplayName = &displayName
			}
		}
		writeAgentBoardJSON(w, http.StatusOK, agentboard.ListRows(projects))
	})
}

// ListFavorites serves GET /api/agent-board/projects/favorites.
func (h *AgentBoardReadHandler) ListFavorites() http.Handler {
	return h.withUser(func(w http.ResponseWriter, r *http.Request, userID string) {
		projects, err := h.store.ListFavorites(r.Context(), userID)
		if err != nil {
			writeJSONError(w, http.StatusServiceUnavailable, "agent board storage is unavailable")
			return
		}
		writeAgentBoardJSON(w, http.StatusOK, projects)
	})
}

// GetProject serves GET /api/agent-board/projects/{project_id}.
func (h *AgentBoardReadHandler) GetProject() http.Handler {
	return h.withUser(func(w http.ResponseWriter, r *http.Request, userID string) {
		projectID, ok := agentBoardProjectID(w, r)
		if !ok {
			return
		}
		project, err := h.store.GetForMember(r.Context(), projectID, userID)
		if err != nil {
			writeJSONError(w, http.StatusServiceUnavailable, "agent board storage is unavailable")
			return
		}
		if project == nil {
			writeJSONError(w, http.StatusNotFound, "项目不存在")
			return
		}
		writeAgentBoardJSON(w, http.StatusOK, project)
	})
}

// ListProjectSessions serves GET /api/agent-board/projects/{project_id}/sessions.
func (h *AgentBoardReadHandler) ListProjectSessions() http.Handler {
	return h.withUser(func(w http.ResponseWriter, r *http.Request, userID string) {
		projectID, ok := agentBoardProjectID(w, r)
		if !ok {
			return
		}
		ctx := r.Context()
		project, err := h.store.GetForMember(ctx, projectID, userID)
		if err != nil {
			writeJSONError(w, http.StatusServiceUnavailable, "agent board storage is unavailable")
			return
		}
		if project == nil {
			writeJSONError(w, http.StatusNotFound, "项目不存在")
			return
		}
		links, err := h.store.ListProjectSessions(ctx, *project)
		if err != nil {
			writeJSONError(w, http.StatusServiceUnavailable, "agent board storage is unavailable")
			return
		}
		writeAgentBoardJSON(w, http.StatusOK, links)
	})
}

// BoardTasks serves both task reads with a single query budget.
func (h *AgentBoardReadHandler) BoardTasks(workspace string, detail bool) http.Handler {
	return h.withUser(func(w http.ResponseWriter, r *http.Request, userID string) {
		projectID, ok := agentBoardProjectID(w, r)
		if !ok {
			return
		}
		var taskID *int64
		if detail {
			id, err := strconv.ParseInt(strings.TrimSpace(r.PathValue("task_id")), 10, 64)
			if err != nil {
				writeJSONError(w, http.StatusUnprocessableEntity, "参数校验失败：task_id 必须是整数")
				return
			}
			taskID = &id
		}
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()

		project, err := h.store.GetForMember(ctx, projectID, userID)
		if err != nil {
			writeBoardTaskReadError(w, ctx, err)
			return
		}
		if project == nil {
			writeJSONError(w, http.StatusNotFound, "项目不存在")
			return
		}
		tasks, err := h.store.Tasks(ctx, workspace, projectID, taskID)
		if err != nil {
			writeBoardTaskReadError(w, ctx, err)
			return
		}
		if !detail {
			writeAgentBoardJSON(w, http.StatusOK, tasks)
		} else if len(tasks) == 0 {
			writeJSONError(w, http.StatusNotFound, "任务不存在")
		} else {
			writeAgentBoardJSON(w, http.StatusOK, tasks[0])
		}
	})
}

func writeBoardTaskReadError(w http.ResponseWriter, ctx context.Context, err error) {
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
		writeJSONError(w, http.StatusGatewayTimeout, "agent board storage query timed out")
		return
	}
	writeJSONError(w, http.StatusServiceUnavailable, "agent board storage is unavailable")
}

// ListMembers serves GET /api/agent-board/projects/{project_id}/members.
//
// Membership of the caller is checked first and reported as 404, not 403: a
// non-member must not learn that the project exists.
func (h *AgentBoardReadHandler) ListMembers() http.Handler {
	return h.withUser(func(w http.ResponseWriter, r *http.Request, userID string) {
		projectID, ok := agentBoardProjectID(w, r)
		if !ok {
			return
		}
		project, err := h.store.GetForMember(r.Context(), projectID, userID)
		if err != nil {
			writeJSONError(w, http.StatusServiceUnavailable, "agent board storage is unavailable")
			return
		}
		if project == nil {
			writeJSONError(w, http.StatusNotFound, "项目不存在")
			return
		}
		members, err := h.store.ListMembers(r.Context(), projectID)
		if err != nil {
			writeJSONError(w, http.StatusServiceUnavailable, "agent board storage is unavailable")
			return
		}
		writeAgentBoardJSON(w, http.StatusOK, members)
	})
}

// SetFavorite serves PUT and DELETE on .../favorite. The method picks the flag;
// the response is the refreshed project either way.
func (h *AgentBoardReadHandler) SetFavorite() http.Handler {
	return h.withUser(func(w http.ResponseWriter, r *http.Request, userID string) {
		projectID, ok := agentBoardProjectID(w, r)
		if !ok {
			return
		}
		project, err := h.store.SetFavorite(r.Context(), projectID, userID, r.Method == http.MethodPut)
		if err != nil {
			writeJSONError(w, http.StatusServiceUnavailable, "agent board storage is unavailable")
			return
		}
		if project == nil {
			writeJSONError(w, http.StatusNotFound, "项目不存在")
			return
		}
		writeAgentBoardJSON(w, http.StatusOK, project)
	})
}

// ListDrafts serves GET /api/agent-board/drafts.
func (h *AgentBoardReadHandler) ListDrafts() http.Handler {
	return h.withUser(func(w http.ResponseWriter, r *http.Request, userID string) {
		drafts, err := h.store.ListDrafts(r.Context(), userID)
		if err != nil {
			writeJSONError(w, http.StatusServiceUnavailable, "agent board storage is unavailable")
			return
		}
		writeAgentBoardJSON(w, http.StatusOK, drafts)
	})
}

func (h *AgentBoardReadHandler) withUser(next func(http.ResponseWriter, *http.Request, string)) http.Handler {
	return auth.RequireAuthenticated(h.auth, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		userID, ok := auth.UserIDFromContext(r.Context())
		if !ok {
			writeJSONError(w, http.StatusUnauthorized, http.StatusText(http.StatusUnauthorized))
			return
		}
		next(w, r, userID)
	}))
}

// agentBoardProjectID reads the path value the router already matched.
//
// A non-numeric segment does reach this handler whenever the router's wildcard
// matched it. The Python route typed project_id as int, so the same request used
// to fail FastAPI's own validation with a 422 before any handler ran. Answering
// 404 here would turn "you sent a bad id" into "no such project", which is a
// different answer the client can act on differently.
func agentBoardProjectID(w http.ResponseWriter, r *http.Request) (int64, bool) {
	raw := strings.TrimSpace(r.PathValue("project_id"))
	projectID, err := strconv.ParseInt(raw, 10, 64)
	if err != nil {
		writeJSONError(w, http.StatusUnprocessableEntity, "参数校验失败：project_id 必须是整数")
		return 0, false
	}
	return projectID, true
}

// writeAgentBoardJSON writes the body the way FastAPI's JSONResponse did.
//
// Two details differ from json.Encoder and both are visible to clients that
// compare raw bytes (extension hosts, snapshots):
//
//   - Encode appends a trailing newline; JSONResponse does not.
//   - Encode HTML-escapes <, > and & ("R&D" becomes "R\u0026D"); the Python
//     serialiser leaves them as-is.
//
// Marshalling through an encoder with the same SetEscapeHTML(false) the error
// helper uses, then writing the bytes without its newline, avoids both.
func writeAgentBoardJSON(w http.ResponseWriter, status int, value any) {
	var buffer bytes.Buffer
	encoder := json.NewEncoder(&buffer)
	encoder.SetEscapeHTML(false)
	err := encoder.Encode(value)
	if err != nil {
		writeJSONError(w, http.StatusInternalServerError, "failed to encode response")
		return
	}
	body := bytes.TrimSuffix(buffer.Bytes(), []byte("\n"))
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(body)
}
