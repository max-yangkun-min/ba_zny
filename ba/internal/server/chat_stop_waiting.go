package server

import (
	"context"
	"encoding/json"
	"errors"
	"os"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
)

// A paused execution has already released its runner. No command pump remains
// to observe StopRun, so finish its wait under the same lock as answer admission.
func (c *chatRuntime) stopWaiting(ctx context.Context, sid, runID string) (bool, error) {
	history, err := sessions.ReadRootMetadataAt(c.business.workspace, sid)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	latest := sessions.ActiveBusinessRun(history)
	if latest == nil || sessions.BusinessRunStatus(*latest) != "waiting_for_input" {
		return false, nil
	}
	writer, err := (runner.HistoryWrites{Workspace: c.business.workspace, Queue: c.queue}).Open(ctx, sid)
	if errors.Is(err, sessions.ErrHistoryBusy) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	defer writer.Close()
	history, err = writer.History()
	if err != nil {
		return false, err
	}
	latest = sessions.ActiveBusinessRun(history)
	if latest == nil || sessions.BusinessRunStatus(*latest) != "waiting_for_input" {
		return false, nil
	}
	var current string
	_ = json.Unmarshal(latest.Extra["run_id"], &current)
	if current != runID {
		return false, nil
	}
	var outcome sessions.RunOutcome
	data, err := json.Marshal(latest.Extra)
	if err != nil {
		return false, err
	}
	if err = json.Unmarshal(data, &outcome); err != nil {
		return false, err
	}
	outcome.Status, outcome.FinishReason, outcome.PauseToolData = "interrupted", "user_stop", nil
	end, err := sessions.RunEndEntry(runID, outcome)
	if err != nil {
		return false, err
	}
	if _, err = writer.Append(ctx, end); err != nil {
		return false, err
	}
	if err = writer.Close(); err != nil {
		return false, err
	}
	// Raw run_end records carry projection data; live SDK lifecycle uses chat:end.
	if c.business.broadcast != nil {
		if err = c.business.broadcast(ctx, "chat:end", sid, map[string]any{"status": "interrupted", "chat_run_id": runID}); err != nil {
			return true, err
		}
	}
	return true, nil
}
