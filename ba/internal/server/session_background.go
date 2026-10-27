package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
)

const backgroundPath = "/api/sessions/{session_id}/background-tasks"

type sessionBackground struct {
	versions *sessionVersionPathResolver
	command  func(string) runner.BackgroundCommand
}
type backgroundRequest struct {
	SessionID string `json:"session_id"`
	UserID    string `json:"user_id"`
	TaskID    string `json:"task_id"`
	Tail      *int   `json:"tail"`
	Debug     bool   `json:"debug"`
	Reason    string `json:"reason"`
	Owner     string `json:"owner"`
}

func (h *sessionBackground) service(ctx context.Context, req backgroundRequest, teardown bool) (runner.BackgroundService, int, error) {
	if validSessionID(req.SessionID) == "" || strings.TrimSpace(req.UserID) == "" {
		return runner.BackgroundService{}, 404, os.ErrNotExist
	}
	session, err := h.versions.reader.Get(ctx, req.SessionID)
	if err != nil {
		return runner.BackgroundService{}, 503, err
	}
	if session == nil {
		// Group deletion removes the row before runtime teardown; only the authenticated
		// internal teardown can use the owner captured when that runtime was assembled.
		if !teardown {
			return runner.BackgroundService{}, 404, os.ErrNotExist
		}
	} else if session.UserID == nil || *session.UserID != req.UserID {
		return runner.BackgroundService{}, 403, errors.New("Access denied")
	}
	version, err := h.versions.resolveOwnerVersion(ctx, req.SessionID, req.UserID)
	if err != nil {
		return runner.BackgroundService{}, 503, err
	}
	service := runner.BackgroundService{Root: filepath.Join(filepath.Dir(version), "bg_logs"), ContainerRoot: "/root/.blade/runtime/" + req.SessionID + "/bg_logs"}
	if h.command != nil {
		service.Command = h.command(req.UserID)
	}
	return service, 0, nil
}

func (h *sessionBackground) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserIDFromContext(r.Context())
	req := backgroundRequest{SessionID: r.PathValue("session_id"), UserID: user, TaskID: strings.TrimSpace(r.PathValue("task_id")), Reason: "user_stop"}
	if value, ok := queryValue(r, "debug"); ok {
		switch strings.ToLower(value) {
		case "true", "t", "yes", "y", "on", "1":
			req.Debug = true
		case "false", "f", "no", "n", "off", "0":
		default:
			writeProblem(w, 422, "Invalid debug")
			return
		}
	}
	operation := "list"
	if r.PathValue("task_id") != "" {
		operation = "detail"
	}
	if r.Method == http.MethodPost {
		operation = "stop"
	}
	if operation == "detail" {
		if value, ok := queryValue(r, "tail"); ok {
			n, err := strconv.Atoi(value)
			if err != nil {
				writeProblem(w, 422, "Invalid tail")
				return
			}
			req.Tail = &n
		}
	}
	h.handle(w, r, req, operation, false)
}

func (h *sessionBackground) internal(w http.ResponseWriter, r *http.Request) {
	var req backgroundRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeProblem(w, 422, "Invalid background request")
		return
	}
	operation := r.PathValue("operation")
	if operation != "list" && operation != "detail" && operation != "stop" && operation != "stop-all" {
		writeProblem(w, 404, "Not Found")
		return
	}
	h.handle(w, r, req, operation, true)
}

func (h *sessionBackground) handle(w http.ResponseWriter, r *http.Request, req backgroundRequest, operation string, internal bool) {
	service, code, err := h.service(r.Context(), req, internal && operation == "stop-all" && req.Reason == "session_teardown")
	if err != nil {
		writeProblem(w, code, err.Error())
		return
	}
	var result any
	switch operation {
	case "list":
		var tasks []map[string]any
		tasks, err = service.List(r.Context(), req.Debug)
		result = tasks
		if internal {
			result = map[string]any{"tasks": tasks}
		}
	case "detail":
		tail := 100
		if req.Tail != nil {
			tail = *req.Tail
		}
		var task map[string]any
		task, err = service.Detail(r.Context(), req.TaskID, tail, req.Debug)
		result = task
		if internal {
			result = map[string]any{"task": task}
		}
	case "stop":
		result, err = service.Stop(r.Context(), req.TaskID, req.Reason, req.Debug)
	case "stop-all":
		var results []map[string]any
		results, err = service.StopAll(r.Context(), req.Reason, req.Owner, req.Debug)
		result = map[string]any{"results": results}
	}
	if err != nil {
		code := 503
		if errors.Is(err, os.ErrNotExist) {
			code = 404
		}
		writeProblem(w, code, http.StatusText(code))
		return
	}
	writeSessionJSON(w, 200, result)
}
