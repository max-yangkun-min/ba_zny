package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/consumer"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

// RegisterRunnerHistoryHandlers registers complete operations. A writer never
// crosses an HTTP request boundary and no lock token is returned to Python.
type RunnerSessionMaintenanceQuery interface {
	SessionMaintenance(context.Context, any, any) error
}

func RegisterRunnerHistoryHandlers(mux *http.ServeMux, writes runner.HistoryWrites, c consumer.Consumer, query RunnerSessionMaintenanceQuery) {
	mux.HandleFunc("POST /api/internal/runner/history/write", func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			SessionID string              `json:"session_id"`
			CommandID string              `json:"command_id"`
			Kind      string              `json:"kind"`
			Write     runner.HistoryWrite `json:"write"`
		}
		if !decodeRunnerRequest(w, r, &request) {
			return
		}
		entry, err := writes.Submit(r.Context(), request.SessionID, request.CommandID, request.Kind, request.Write)
		if err == nil && entry.Kind == "" {
			entry, err = awaitHistoryWrite(r.Context(), writes, request.SessionID, request.CommandID)
		}
		if err != nil {
			writeRunnerError(w, err)
			return
		}
		writeHistoryJSON(w, http.StatusOK, map[string]any{"record": entry})
	})
	mux.HandleFunc("POST /api/internal/runner/history/import", func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			SessionID string `json:"session_id"`
			Archive   string `json:"archive"`
		}
		if !decodeRunnerRequest(w, r, &request) {
			return
		}
		entry, err := importRunnerHistory(r.Context(), writes, c, request.SessionID, request.Archive)
		if err != nil {
			writeRunnerError(w, err)
			return
		}
		writeHistoryJSON(w, http.StatusOK, map[string]any{"record": entry})
	})
	mux.HandleFunc("POST /api/internal/runner/answer", func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			SessionID       string         `json:"session_id"`
			UserID          string         `json:"user_id"`
			RunID           string         `json:"run_id"`
			Answer          map[string]any `json:"answer"`
			ResumeOnRestart *bool          `json:"resume_on_restart"`
		}
		if !decodeRunnerRequest(w, r, &request) {
			return
		}
		toolCallID, _ := request.Answer["tool_call_id"].(string)
		// The internal service is authenticated, and still checks the bound
		// user before writing an answer on their behalf.
		var owner string
		err := c.DB.QueryRowContext(r.Context(), "SELECT user_id FROM sessions WHERE id="+sqlBind(c.Postgres, 1), request.SessionID).Scan(&owner)
		if err != nil || owner != request.UserID {
			http.Error(w, "session not found", http.StatusNotFound)
			return
		}
		prepared, err := PrepareRunnerAnswer(r.Context(), writes.Workspace, writes.Queue,
			request.SessionID, request.UserID, toolCallID, request.Answer, request.RunID, request.ResumeOnRestart)
		if err != nil {
			writeRunnerError(w, err)
			return
		}
		writeHistoryJSON(w, http.StatusOK, prepared)
	})
	for _, operation := range []string{"delete", "purge", "reset", "checkpoint", "configuration"} {
		mux.HandleFunc("POST /api/internal/runner/history/"+operation, func(w http.ResponseWriter, r *http.Request) {
			var request map[string]json.RawMessage
			if !decodeRunnerRequest(w, r, &request) {
				return
			}
			var sid string
			_ = json.Unmarshal(request["session_id"], &sid)
			writeError := func(err error) {
				if operation == "checkpoint" || operation == "configuration" {
					writeRunnerMaintenanceError(w, sid, err)
					return
				}
				writeRunnerError(w, err)
			}
			var writer *sessions.Writer
			var err error
			if operation == "purge" {
				// Orphan cleanup also accepts incomplete legacy directories. Do
				// not widen ordinary readers/writers or recreate an indexed run.
				var found string
				err = c.DB.QueryRowContext(r.Context(), "SELECT id FROM sessions WHERE id="+sqlBind(c.Postgres, 1), sid).Scan(&found)
				if err == nil {
					http.Error(w, "Session must be deleted before purge", http.StatusConflict)
					return
				}
				if errors.Is(err, sql.ErrNoRows) {
					writer, err = sessions.OpenPurgeWriter(writes.Workspace, sid)
				}
			} else {
				writer, err = openRunnerMaintenanceWriter(r.Context(), writes, sid, operation == "checkpoint" || operation == "delete")
			}
			if err != nil {
				writeError(err)
				return
			}
			defer writer.Close()
			if operation == "configuration" {
				entries, readErr := writer.Entries()
				if readErr != nil {
					writeError(readErr)
					return
				}
				// A handoff can release the writer while the business run remains
				// open. Reject that interval as well as a physically busy writer.
				active := sessions.ActiveBusinessRun(sessions.HistoryFromEntries(entries))
				if active != nil && active.Kind != "run_end" {
					writeError(sessions.ErrHistoryBusy)
					return
				}
			}
			request["operation"], _ = json.Marshal(operation)
			var result struct {
				Deleted  bool            `json:"deleted"`
				Result   map[string]any  `json:"result"`
				Record   sessions.Entry  `json:"record"`
				TargetID string          `json:"target_id"`
				Linear   bool            `json:"linear"`
				Cleanup  json.RawMessage `json:"cleanup"`
			}
			if query == nil {
				http.Error(w, "maintenance callback unavailable", http.StatusServiceUnavailable)
				return
			}
			if err = query.SessionMaintenance(context.WithoutCancel(r.Context()), request, &result); err != nil {
				writeError(err)
				return
			}
			switch operation {
			case "delete", "purge":
				if result.Deleted || operation == "purge" {
					err = writer.ClearContents(false)
				}
			case "reset":
				var header sessions.Entry
				if err = json.Unmarshal(request["header"], &header); err == nil {
					var raw []byte
					raw, err = json.Marshal(header)
					if err == nil {
						err = writer.ClearContents(true)
					}
					if err == nil {
						_, err = writer.ImportHistory(context.WithoutCancel(r.Context()), append(raw, '\n'), nil)
					}
					if err == nil {
						_, err = c.DB.ExecContext(context.WithoutCancel(r.Context()), "UPDATE sessions SET status='created',feedback_eligible_entry_id=NULL WHERE id="+sqlBind(c.Postgres, 1), sid)
					}
				}
			case "checkpoint":
				if result.Linear {
					_, err = writer.TruncateTo(context.WithoutCancel(r.Context()), result.TargetID)
				} else if result.Record.Kind != "" {
					_, err = writer.Append(context.WithoutCancel(r.Context()), result.Record)
				}
				if err == nil && (result.Linear || result.Record.Kind != "") && len(result.Cleanup) > 0 && string(result.Cleanup) != "null" {
					var finalized struct {
						OK bool `json:"ok"`
					}
					cleanupErr := query.SessionMaintenance(context.WithoutCancel(r.Context()), map[string]json.RawMessage{
						"session_id": request["session_id"], "operation": json.RawMessage(`"checkpoint-finalize"`), "cleanup": result.Cleanup,
					}, &finalized)
					if cleanupErr != nil || !finalized.OK {
						log.Printf("runner checkpoint committed but snapshot cleanup failed for session %q: %v", sid, cleanupErr)
						if result.Result == nil {
							result.Result = make(map[string]any)
						}
						result.Result["history_committed"] = true
						result.Result["file_checkpoint_cleanup_failed"] = true
						result.Result["warning"] = "历史已回溯，文件快照整理未完成，请刷新后检查当前文件。"
					}
				}
			}
			if err == nil && operation != "delete" && operation != "purge" && operation != "configuration" {
				err = c.Consume(context.WithoutCancel(r.Context()), sid)
			}
			if err != nil {
				writeError(err)
				return
			}
			if result.Result != nil {
				writeHistoryJSON(w, http.StatusOK, result.Result)
			} else {
				writeHistoryJSON(w, http.StatusOK, map[string]any{"deleted": result.Deleted, "ok": true})
			}
		})
	}

}

func writeRunnerMaintenanceError(w http.ResponseWriter, sessionID string, err error) {
	// Keep the cause in server diagnostics. An unclassified callback/storage
	// failure is not an invalid user checkpoint and must not become HTTP 400.
	log.Printf("runner maintenance failed for session %q: %v", sessionID, err)
	status := http.StatusInternalServerError
	var upstream *serverapi.StatusError
	if errors.As(err, &upstream) {
		switch upstream.Code {
		case 400, 403, 404, 409, 422, 502, 503, 504:
			status = upstream.Code
		}
	}
	if errors.Is(err, sessions.ErrHistoryBusy) {
		status = http.StatusConflict
	} else if errors.Is(err, context.DeadlineExceeded) {
		status = http.StatusGatewayTimeout
	}
	writeHistoryJSON(w, status, map[string]any{"error": err.Error()})
}

func decodeRunnerRequest(w http.ResponseWriter, r *http.Request, target any) bool {
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<20))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		http.Error(w, "invalid runner operation", http.StatusBadRequest)
		return false
	}
	return true
}

func writeRunnerError(w http.ResponseWriter, err error) {
	code := http.StatusBadRequest
	if errors.Is(err, sessions.ErrHistoryBusy) {
		code = http.StatusConflict
	}
	if errors.Is(err, context.DeadlineExceeded) {
		code = http.StatusGatewayTimeout
	}
	writeHistoryJSON(w, code, map[string]any{"error": err.Error()})
}

func awaitHistoryWrite(ctx context.Context, writes runner.HistoryWrites, sid, commandID string) (sessions.Entry, error) {
	ticker := time.NewTicker(50 * time.Millisecond)
	defer ticker.Stop()
	for {
		// A previous holder may have released the lock just after enqueueing.
		if err := writes.DrainIdle(ctx, sid); err != nil {
			return sessions.Entry{}, err
		}
		history, err := sessions.ReadRootMetadataAt(writes.Workspace, sid)
		if err != nil {
			return sessions.Entry{}, err
		}
		for _, entry := range history.Entries {
			var id string
			_ = json.Unmarshal(entry.Extra["command_id"], &id)
			if id == commandID {
				return entry, nil
			}
		}
		select {
		case <-ctx.Done():
			return sessions.Entry{}, ctx.Err()
		case <-ticker.C:
		}
	}
}

// An ended business run may still hold the writer for automatic compaction.
// Preserve rewind/delete's cancellation semantics without stopping a live chat.
func openRunnerMaintenanceWriter(ctx context.Context, writes runner.HistoryWrites, sid string, cancelCompaction bool) (*sessions.Writer, error) {
	writer, err := writes.Open(ctx, sid)
	if !errors.Is(err, sessions.ErrHistoryBusy) || !cancelCompaction {
		return writer, err
	}
	history, err := sessions.ReadRootMetadataAt(writes.Workspace, sid)
	if err != nil {
		return nil, err
	}
	rid := activeManualCompaction(history)
	if rid == "" {
		control := sessions.ActiveBusinessRun(history)
		if control == nil || control.Kind != "run_end" {
			return nil, sessions.ErrHistoryBusy
		}
		_ = json.Unmarshal(control.Extra["run_id"], &rid)
	}
	if rid == "" {
		return nil, sessions.ErrHistoryBusy
	}
	payload, _ := json.Marshal(map[string]string{"run_id": rid})
	_, err = writes.Queue.SendCommand(ctx, sid, runner.Command{ID: fmt.Sprintf("maintenance-cancel-%d", time.Now().UnixNano()), Kind: "CancelCompaction", Payload: payload})
	if err != nil {
		return nil, err
	}
	ticker := time.NewTicker(25 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-ticker.C:
			writer, err = writes.Open(ctx, sid)
			if !errors.Is(err, sessions.ErrHistoryBusy) {
				return writer, err
			}
		}
	}
}

// Close the source before sending any response so the synchronous caller can
// unlink its staging file. A lost caller never invalidates an already-open fd.
func importRunnerHistory(ctx context.Context, writes runner.HistoryWrites, c consumer.Consumer, sessionID, archive string) (sessions.Entry, error) {
	source, err := sessions.OpenHistoryImportArchive(writes.Workspace, sessionID, archive)
	if err != nil {
		return sessions.Entry{}, err
	}
	defer source.Close()
	writer, err := writes.Open(ctx, sessionID)
	if err != nil {
		return sessions.Entry{}, err
	}
	defer writer.Close()
	entry, err := writer.ImportArchive(ctx, source)
	if err == nil {
		err = c.Consume(ctx, sessionID)
	}
	return entry, err
}
