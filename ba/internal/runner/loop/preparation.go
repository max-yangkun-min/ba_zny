package loop

import (
	"context"
	"encoding/json"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
)

// Keep only changes in the root journal. Retries and runner restarts consult
// the same request/run records, without a separate persistent waiting flag.
func (e *Engine) reportPreparation(ctx context.Context, claim runner.PendingRun, code string) error {
	input := claim.Request.Input
	if input == nil || input.ClientRequestID == "" {
		return nil
	}
	writer, err := (runner.HistoryWrites{Workspace: e.Workspace, Queue: e.Redis}).Open(ctx, claim.Request.SessionID)
	if err != nil {
		return err
	}
	defer writer.Close()
	entries, err := writer.Entries()
	if err != nil {
		return err
	}
	previous := ""
	for _, entry := range entries {
		var runID, requestID string
		_ = json.Unmarshal(entry.Extra["run_id"], &runID)
		if runID != claim.Request.RunID {
			continue
		}
		if entry.Kind == "run_start" || entry.Kind == "run_end" || entry.Kind == "run_rejected" {
			return nil
		}
		if entry.Kind == "run_preparation" {
			_ = json.Unmarshal(entry.Extra["client_request_id"], &requestID)
			if requestID == input.ClientRequestID {
				_ = json.Unmarshal(entry.Extra["code"], &previous)
			}
		}
	}
	if previous == code {
		return nil
	}
	entry, err := sessions.RunPreparationEntry(input.ClientRequestID, claim.Request.RunID, code)
	if err != nil {
		return err
	}
	_, err = writer.Append(ctx, entry)
	return err
}
