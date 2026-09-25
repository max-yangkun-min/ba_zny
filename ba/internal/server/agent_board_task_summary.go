package server

import (
	"net/http"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/agentboard"
)

// boardTaskSummaryPath lists task counts for every project the caller can see,
// so the project list page does not read each project's full task list just to
// count it. The per-project board-tasks route stays on Python unchanged.
const boardTaskSummaryPath = "/api/agent-board/board-task-summary"

type boardTaskSummaryResponse struct {
	Projects []agentboard.ProjectTaskSummary `json:"projects"`
}

type BoardTaskSummaryHandler struct {
	store *agentboard.Store
	auth  *auth.Client
	now   func() time.Time
}

func NewBoardTaskSummaryHandler(store *agentboard.Store, authClient *auth.Client) *BoardTaskSummaryHandler {
	return &BoardTaskSummaryHandler{store: store, auth: authClient, now: time.Now}
}

// Handler serves GET /api/agent-board/board-task-summary. Visibility is
// project membership, the same rule as GET /api/agent-board/projects and
// GET /api/agent-board/projects/{id}/board-tasks in Python.
func (h *BoardTaskSummaryHandler) Handler() http.Handler {
	return auth.RequireAuthenticated(h.auth, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			methodNotAllowed(w, http.MethodGet)
			return
		}
		userID, ok := auth.UserIDFromContext(r.Context())
		if !ok {
			writeJSONError(w, http.StatusUnauthorized, http.StatusText(http.StatusUnauthorized))
			return
		}
		summaries, err := h.store.TaskSummaries(r.Context(), userID, h.now())
		if err != nil {
			writeJSONError(w, http.StatusServiceUnavailable, "agent board storage is unavailable")
			return
		}
		writeUserJSON(w, http.StatusOK, boardTaskSummaryResponse{Projects: summaries})
	}))
}
