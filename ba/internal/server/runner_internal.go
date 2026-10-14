package server

import (
	"context"
	"crypto/hmac"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"os"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
)

// runnerServiceAuth is shared by all runner operations on the existing
// loopback server. User bearer tokens never authorize this control plane.
func runnerServiceAuth(key []byte, next http.Handler) http.Handler {
	expected := []byte(serviceauth.Bearer(key))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !hmac.Equal([]byte(r.Header.Get("Authorization")), expected) {
			http.Error(w, "service authentication required", http.StatusUnauthorized)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func registerRunnerPythonQueries(mux *http.ServeMux, query *serverapi.Client, retainedWorker string) (http.Handler, error) {
	handler, err := query.PythonHandler(retainedWorker)
	if err != nil {
		return nil, err
	}
	mux.Handle(serverapi.GatewayPythonPrefix+"/", http.StripPrefix(serverapi.GatewayPythonPrefix, handler))
	return handler, nil
}

type runnerStateError struct {
	status  int
	message string
}

func (e *runnerStateError) Error() string { return e.message }

type runnerStateRequest struct {
	SessionID      string  `json:"session_id"`
	BranchTip      *string `json:"branch_tip,omitempty"`
	IncludePending bool    `json:"include_pending,omitempty"`
}

type runnerControlState struct {
	RunID                string         `json:"run_id"`
	Status               string         `json:"status"`
	LogSeq               uint64         `json:"log_seq"`
	Source               string         `json:"source"`
	MaintenanceRunID     string         `json:"maintenance_run_id,omitempty"`
	Busy                 bool           `json:"busy"`
	AdmissionLogSeq      uint64         `json:"admission_log_seq"`
	PendingChildQuestion map[string]any `json:"pending_child_question,omitempty"`
}

func readRunnerControlState(ctx context.Context, workspace string, readRoot func(context.Context, string) (sessions.History, error), db *sql.DB, postgres bool, request runnerStateRequest) (runnerControlState, error) {
	history, err := readRoot(ctx, request.SessionID)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return runnerControlState{}, &runnerStateError{http.StatusBadRequest, "cannot read session state"}
	}
	result := runnerControlState{Status: "created", Source: "runner", MaintenanceRunID: activeManualCompaction(history), AdmissionLogSeq: sessions.AdmissionLogSeq(history)}
	if err == nil {
		guard, guardErr := sessions.TryHistoryGuard(workspace, request.SessionID)
		result.Busy = errors.Is(guardErr, sessions.ErrHistoryBusy)
		if guard != nil {
			guard.Close()
		}
		// A newly indexed session can precede history-directory preparation.
		if errors.Is(guardErr, os.ErrNotExist) && len(history.Entries) == 0 {
			guardErr = nil
		}
		if guardErr != nil && !result.Busy {
			return runnerControlState{}, guardErr
		}
	}
	if control := sessions.ActiveBusinessRun(history); control != nil {
		_ = json.Unmarshal(control.Extra["run_id"], &result.RunID)
		result.Status = sessions.BusinessRunStatus(*control)
		result.LogSeq = control.LogSeq
	}
	var dbStatus string
	var replay sql.NullString
	err = db.QueryRowContext(ctx, "SELECT status,replay_state FROM sessions WHERE id="+sqlBind(postgres, 1), request.SessionID).Scan(&dbStatus, &replay)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return runnerControlState{}, err
	}
	if replayOwnsState(history, dbStatus, replay, result.RunID, result.Status, result.LogSeq) {
		result.Source, result.RunID, result.Status = "replay", "replay", dbStatus
	}

	// Reuse the answer validator's branch/run-control decision. Idless
	// child_pause records are not Python conversation DAG nodes.
	selected := history
	if request.BranchTip != nil {
		found := *request.BranchTip == ""
		for _, entry := range history.Entries {
			if entry.ID == *request.BranchTip {
				found = true
				break
			}
		}
		if !found {
			return runnerControlState{}, &runnerStateError{http.StatusNotFound, "branch not found"}
		}
		selected.ActiveBranch = *request.BranchTip
	}
	if request.IncludePending && result.Source != "replay" {
		for _, question := range sessions.PendingQuestions(selected) {
			if question.LoopName == "root" || question.Answered {
				continue
			}
			result.PendingChildQuestion = make(map[string]any, len(question.Pause)+1)
			for key, value := range question.Pause {
				result.PendingChildQuestion[key] = value
			}
			result.PendingChildQuestion["tool_call_id"] = question.ToolCallID
			break
		}
	}
	return result, nil
}

func registerRunnerStateHandler(mux *http.ServeMux, workspace string, readRoot func(context.Context, string) (sessions.History, error), db *sql.DB, postgres bool) {
	mux.HandleFunc("POST /api/internal/runner/state", func(w http.ResponseWriter, r *http.Request) {
		var request runnerStateRequest
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&request); err != nil || request.SessionID == "" {
			http.Error(w, "session_id is required", http.StatusBadRequest)
			return
		}
		result, err := readRunnerControlState(r.Context(), workspace, readRoot, db, postgres, request)
		if err != nil {
			var stateError *runnerStateError
			if errors.As(err, &stateError) {
				http.Error(w, stateError.message, stateError.status)
			} else {
				writeRunnerError(w, err)
			}
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(result)
	})
}

// Manual maintenance is independently stoppable without presenting a new chat.
func activeManualCompaction(history sessions.History) string {
	for i := len(history.Entries) - 1; i >= 0; i-- {
		entry := history.Entries[i]
		if entry.Kind != "run_start" && entry.Kind != "run_end" {
			continue
		}
		var spec struct {
			StartReason string `json:"start_reason"`
		}
		_ = json.Unmarshal(entry.Extra["run_spec"], &spec)
		if entry.Kind == "run_start" && spec.StartReason == "manual-compaction" {
			var id string
			_ = json.Unmarshal(entry.Extra["run_id"], &id)
			return id
		}
		return ""
	}
	return ""
}

// replayOwnsState keeps reconnect playback and ordinary runner state consistent.
func replayOwnsState(history sessions.History, dbStatus string, replay sql.NullString, runID, status string, seq uint64) bool {
	var playback struct {
		Status          string `json:"status"`
		SourceSessionID string `json:"source_session_id"`
	}
	if replay.Valid {
		_ = json.Unmarshal([]byte(replay.String), &playback)
	}
	latestMessage := uint64(0)
	for _, entry := range history.ActiveBranchEntries() {
		if entry.Kind == "message" && (entry.LoopName == "" || entry.LoopName == "root") && entry.LogSeq > latestMessage {
			latestMessage = entry.LogSeq
		}
	}
	// Playback writes the existing SQL running status while the same Go
	// holder owns the log. Before its first message there is no new cursor.
	playbackStarting := playback.Status == "replay" && dbStatus == "running" && status != "running"
	return status != "running" && playback.SourceSessionID != "" && dbStatus != "" && (runID == "" || latestMessage > seq || playbackStarting)
}
