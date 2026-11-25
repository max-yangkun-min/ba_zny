package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/consumer"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

// Refresh the recovery candidate before publishing or writing history.
func touchSession(ctx context.Context, db *sql.DB, postgres bool, sid string) error {
	_, err := db.ExecContext(ctx, "UPDATE sessions SET updated_at="+sqlBind(postgres, 1)+" WHERE id="+sqlBind(postgres, 2), time.Now().UTC().Format(time.RFC3339Nano), sid)
	return err
}

// RegisterRunnerHistoryHandlers registers complete operations. A writer never
// crosses an HTTP request boundary and no lock token is returned to Python.
type RunnerSessionMaintenanceQuery interface {
	SessionMaintenance(context.Context, any, any) error
}

func RegisterRunnerHistoryHandlers(mux *http.ServeMux, writes runner.HistoryWrites, c consumer.Consumer, query RunnerSessionMaintenanceQuery, removeChildren ...func(context.Context, string) error) {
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
		if request.Kind == "Truncate" || request.Write.Record.Kind == "workspace_change" || request.Write.Record.Kind == "message" {
			if err := touchSession(r.Context(), c.DB, c.Postgres, request.SessionID); err != nil {
				writeRunnerError(w, err)
				return
			}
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
			ReceivedAt      string         `json:"received_at"`
			TimeZone        string         `json:"time_zone"`
		}
		if !decodeRunnerRequest(w, r, &request) {
			return
		}
		toolCallID, _ := request.Answer["tool_call_id"].(string)
		var owner string
		err := c.DB.QueryRowContext(r.Context(), "SELECT user_id FROM sessions WHERE id="+sqlBind(c.Postgres, 1), request.SessionID).Scan(&owner)
		if err != nil || owner != request.UserID {
			http.Error(w, "session not found", http.StatusNotFound)
			return
		}
		if err := touchSession(r.Context(), c.DB, c.Postgres, request.SessionID); err != nil {
			writeRunnerError(w, err)
			return
		}
		prepared, err := PrepareRunnerAnswerWithMeta(r.Context(), writes.Workspace, writes.Queue,
			request.SessionID, request.UserID, toolCallID, request.Answer, request.RunID, request.ResumeOnRestart,
			AnswerReceptionMeta{ReceivedAt: request.ReceivedAt, TimeZone: request.TimeZone})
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
			if operation == "delete" && string(request["storage_cleanup"]) == "true" {
				deleteIdleStorageSession(w, r, sid, writes, c, query)
				return
			}
			var writer *sessions.Writer
			var err error
			if operation == "purge" {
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
				active := sessions.ActiveBusinessRun(sessions.HistoryFromEntries(entries))
				if active != nil && active.Kind != "run_end" {
					writeError(sessions.ErrHistoryBusy)
					return
				}
			}
			if operation == "delete" && len(removeChildren) > 0 {
				if err := removeChildren[0](r.Context(), sid); err != nil {
					writeError(err)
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
				if result.Linear || result.Record.Kind != "" {
					if err = touchSession(context.WithoutCancel(r.Context()), c.DB, c.Postgres, sid); err != nil {
						writeError(err)
						return
					}
				}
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
			if operation == "configuration" {
				if scheduleErr := scheduleEconomicalCompaction(r.Context(), writes, c.DB, c.Postgres, sid, request["configuration"], writer); scheduleErr != nil {
					writeError(scheduleErr)
					return
				}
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
	if status == http.StatusUnprocessableEntity && upstream != nil {
		// The configuration callback logs safe fields. Avoid logging the raw error body.
		if message := missingMCPToolsMessage(upstream.Body); message != "" {
			writeHistoryJSON(w, status, map[string]any{"detail": message})
			return
		}
		log.Printf("runner maintenance failed for session %q: HTTP %d", sessionID, status)
	} else {
		log.Printf("runner maintenance failed for session %q: %v", sessionID, err)
	}
	writeHistoryJSON(w, status, map[string]any{"error": runnerHistoryErrorMessage(status)})
}

var (
	mcpDiagnosticSourceID = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_-]{0,31}$`)
	mcpDiagnosticToolName = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,128}$`)
)

func missingMCPToolsMessage(body string) string {
	var response struct {
		Detail struct {
			Code         string   `json:"code"`
			SourceID     string   `json:"source_id"`
			MissingTools []string `json:"missing_tools"`
			MissingCount int      `json:"missing_count"`
		} `json:"detail"`
	}
	if json.Unmarshal([]byte(body), &response) != nil {
		return ""
	}
	detail := response.Detail
	if detail.Code != "mcp_configured_tools_missing" ||
		detail.MissingCount < 1 || detail.MissingCount > 128 ||
		len(detail.MissingTools) > 10 || len(detail.MissingTools) > detail.MissingCount ||
		(detail.SourceID != "[redacted]" && !mcpDiagnosticSourceID.MatchString(detail.SourceID)) {
		return ""
	}
	for _, name := range detail.MissingTools {
		if !mcpDiagnosticToolName.MatchString(name) {
			return ""
		}
	}
	message := "MCP 来源"
	if detail.SourceID != "[redacted]" {
		message += "「" + detail.SourceID + "」"
	}
	message += fmt.Sprintf("缺少 %d 个已配置工具", detail.MissingCount)
	if len(detail.MissingTools) > 0 {
		message += "（" + strings.Join(detail.MissingTools, "、") + "）"
	}
	return message + "，请核对工具名单后重新提交。"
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
	log.Printf("runner history operation failed: %v", err)
	code := http.StatusBadRequest
	if errors.Is(err, sessions.ErrHistoryBusy) {
		code = http.StatusConflict
	}
	if errors.Is(err, context.DeadlineExceeded) {
		code = http.StatusGatewayTimeout
	}
	writeHistoryJSON(w, code, map[string]any{"error": runnerHistoryErrorMessage(code)})
}

func runnerHistoryErrorMessage(status int) string {
	switch status {
	case http.StatusConflict:
		return "对话记录正在处理中，请稍后重试。"
	case http.StatusGatewayTimeout:
		return "处理对话记录超时，请稍后重试。"
	case http.StatusForbidden:
		return "当前账号没有权限操作此对话记录。"
	case http.StatusNotFound:
		return "找不到所需的对话记录。"
	default:
		return "暂时无法处理对话记录，请稍后重试。"
	}
}

func awaitHistoryWrite(ctx context.Context, writes runner.HistoryWrites, sid, commandID string) (sessions.Entry, error) {
	ticker := time.NewTicker(50 * time.Millisecond)
	defer ticker.Stop()
	for {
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
	if err := touchSession(ctx, c.DB, c.Postgres, sessionID); err != nil {
		return sessions.Entry{}, err
	}
	// Imported history has no authenticated input binding. New work gets its own trigger.
	entry, err := writer.ImportArchive(ctx, source)
	if err == nil {
		err = c.Consume(ctx, sessionID)
	}
	return entry, err
}
