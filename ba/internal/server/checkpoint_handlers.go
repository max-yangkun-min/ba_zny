package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

// CheckpointLoader supplies one immutable history snapshot per request. The
// interface keeps this read handler independent from database/session wiring;
// traffic registration and ownership middleware are intentionally left to the
// cut-over issue (#2226).
type CheckpointLoader interface {
	Load(context.Context, string) (sessions.History, error)
}

type CheckpointLoaderFunc func(context.Context, string) (sessions.History, error)

func (f CheckpointLoaderFunc) Load(ctx context.Context, id string) (sessions.History, error) {
	return f(ctx, id)
}

type CheckpointHandler struct{ Loader CheckpointLoader }

// FileCheckpointLoader reads the modern workspace layout without mutating it.
// Production callers should still wrap the handler with session ownership
// middleware before exposing it on a route.
type FileCheckpointLoader struct{ Workspace string }

func NewFileCheckpointLoader(workspace string) FileCheckpointLoader {
	return FileCheckpointLoader{Workspace: workspace}
}
func (l FileCheckpointLoader) Load(_ context.Context, id string) (sessions.History, error) {
	if validCheckpointID(id) == "" || filepath.IsAbs(id) {
		return sessions.History{}, os.ErrNotExist
	}
	root := filepath.Join(l.Workspace, id, ".blade", "history")
	return sessions.ReadRootHistory(root)
}

func NewCheckpointHandler(loader CheckpointLoader) (*CheckpointHandler, error) {
	if loader == nil {
		return nil, errors.New("checkpoint loader is required")
	}
	return &CheckpointHandler{Loader: loader}, nil
}

// Checkpoints serves GET /{session_id}/checkpoints. It accepts an explicit
// session_id query value for tests and the path forms used by both routers.
func (h *CheckpointHandler) Checkpoints(w http.ResponseWriter, r *http.Request) {
	if h == nil || h.Loader == nil {
		writeCheckpointError(w, http.StatusInternalServerError, "checkpoint loader is unavailable")
		return
	}
	id := checkpointSessionID(r)
	if id == "" {
		writeCheckpointError(w, http.StatusBadRequest, "invalid session id")
		return
	}
	history, err := h.Loader.Load(r.Context(), id)
	if err != nil {
		status := http.StatusInternalServerError
		if errors.Is(err, os.ErrNotExist) {
			status = http.StatusNotFound
		}
		writeCheckpointError(w, status, "failed to read session checkpoints")
		return
	}
	granularity := sessions.CheckpointUserMessage
	if raw := r.URL.Query().Get("granularity"); raw != "" {
		granularity = sessions.CheckpointGranularity(raw)
	}
	var tip *string
	if raw, ok := r.URL.Query()["branch_tip"]; ok && len(raw) > 0 {
		tip = &raw[0]
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(history.ListCheckpoints(granularity, tip))
}

func checkpointSessionID(r *http.Request) string {
	parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
	for i, part := range parts {
		if part == "checkpoints" && i > 0 {
			id, _ := url.PathUnescape(parts[i-1])
			return validCheckpointID(id)
		}
	}
	if raw := r.URL.Query().Get("session_id"); raw != "" {
		if id, err := url.PathUnescape(raw); err == nil {
			return validCheckpointID(id)
		}
	}
	return ""
}

func validCheckpointID(id string) string {
	if id == "" || id == "." || id == ".." || strings.ContainsAny(id, `/\\`) {
		return ""
	}
	return id
}

func writeCheckpointError(w http.ResponseWriter, status int, detail string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"detail": detail})
}
