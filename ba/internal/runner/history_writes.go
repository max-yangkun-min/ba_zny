package runner

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/observability"
)

// HistoryWrite is shared by direct writes and commands. BranchTip nil means
// session-wide metadata; a pointer to "" explicitly targets the empty branch.
// RunID identifies the source run, which may have ended before finalization.
type HistoryWrite struct {
	Record    sessions.Entry `json:"record,omitempty"`
	TargetID  string         `json:"target_id,omitempty"`
	BranchTip *string        `json:"branch_tip,omitempty"`
	RunID     string         `json:"run_id,omitempty"`
}

type HistoryWrites struct {
	Workspace string
	Queue     Redis
}

// Open acquires the nonblocking file lock, then drains history commands before
// callers perform their own operation. No lease is consulted. Close is required.
func (s HistoryWrites) Open(ctx context.Context, sid string) (*sessions.Writer, error) {
	return s.open(ctx, sid, false)
}

func (s HistoryWrites) open(ctx context.Context, sid string, admission bool) (*sessions.Writer, error) {
	if s.Queue.Client == nil {
		return nil, errors.New("history command queue is required")
	}
	var w *sessions.Writer
	var err error
	started := time.Now()
	if admission {
		w, err = sessions.OpenAdmissionWriter(s.Workspace, sid, s.Queue.Publisher(sid), s.Queue.BatchPublisher(sid))
		observability.Stage("admission_open_writer", time.Since(started))
	} else {
		w, err = sessions.OpenWriter(s.Workspace, sid, s.Queue.Publisher(sid), s.Queue.BatchPublisher(sid))
	}
	if err != nil {
		return nil, err
	}
	started = time.Now()
	err = s.Drain(ctx, sid, w)
	if admission {
		observability.Stage("admission_drain", time.Since(started))
	}
	if err != nil {
		return nil, errors.Join(err, w.Close())
	}
	return w, nil
}

// Submit returns a durable record when written directly, or an empty record
// when queued. commandID must be stable when retrying the same operation.
func (s HistoryWrites) Submit(ctx context.Context, sid, commandID, kind string, write HistoryWrite) (sessions.Entry, error) {
	if commandID == "" || (kind != "AppendRecord" && kind != "Truncate") {
		return sessions.Entry{}, errors.New("history command id and AppendRecord/Truncate kind are required")
	}
	payload, err := json.Marshal(write)
	if err != nil {
		return sessions.Entry{}, err
	}
	command := Command{ID: commandID, Kind: kind, Payload: payload}
	w, err := s.Open(ctx, sid)
	if errors.Is(err, sessions.ErrHistoryBusy) {
		_, err = s.Queue.SendCommand(ctx, sid, command)
		return sessions.Entry{}, err
	}
	if err != nil {
		return sessions.Entry{}, err
	}
	defer w.Close()
	return applyHistoryWrite(ctx, w, command)
}

// DrainIdle is the unit of work for the runner maintenance backlog scan. It does not
// start a scanner; a busy session is left to its owner. Non-history commands
// remain queued for the run that knows how to handle them.
func (s HistoryWrites) DrainIdle(ctx context.Context, sid string) error {
	if s.Queue.Client == nil {
		return errors.New("history command queue is required")
	}
	// Retained control commands do not require a history, even after session deletion.
commands:
	for after := "0"; ; {
		pending, err := s.Queue.ReadCommandsAfter(ctx, sid, after)
		if err != nil {
			return err
		}
		if len(pending) == 0 {
			return nil
		}
		for _, msg := range pending {
			if historyCommand(msg.Command.Kind) {
				break commands
			}
			after = msg.ID
		}
	}
	w, err := s.Open(ctx, sid)
	if errors.Is(err, sessions.ErrHistoryBusy) {
		return nil
	}
	if err != nil {
		return err
	}
	return w.Close()
}

func (s HistoryWrites) Drain(ctx context.Context, sid string, w *sessions.Writer) error {
	after := "0"
	for {
		pending, err := s.Queue.ReadCommandsAfter(ctx, sid, after)
		if err != nil {
			return err
		}
		if len(pending) == 0 {
			return nil
		}
		for _, msg := range pending {
			after = msg.ID
			if !historyCommand(msg.Command.Kind) {
				continue
			}
			if _, err := applyHistoryWrite(ctx, w, msg.Command); err != nil {
				return err
			}
			if err := s.Queue.AckCommand(ctx, sid, msg.ID); err != nil {
				return err
			}
		}
	}
}

func historyCommand(kind string) bool { return kind == "AppendRecord" || kind == "Truncate" }

func applyHistoryWrite(ctx context.Context, w *sessions.Writer, command Command) (sessions.Entry, error) {
	if command.ID == "" {
		return sessions.Entry{}, errors.New("history command id is required")
	}
	entries, err := w.Entries()
	if err != nil {
		return sessions.Entry{}, err
	}
	for _, entry := range entries {
		var id string
		_ = json.Unmarshal(entry.Extra["command_id"], &id)
		if id == command.ID {
			return entry, nil
		}
	}
	var write HistoryWrite
	if err = json.Unmarshal(command.Payload, &write); err != nil {
		return sessions.Entry{}, err
	}
	if !writeTargetPresent(entries, write) {
		return w.Append(ctx, sessions.Entry{Kind: "history_write_result", Extra: map[string]json.RawMessage{
			"command_id": quoted(command.ID), "status": quoted("stale_target"),
		}})
	}
	switch command.Kind {
	case "AppendRecord":
		entry := write.Record
		if entry.Kind == "" {
			return sessions.Entry{}, errors.New("record kind is required")
		}
		if write.BranchTip != nil && entry.ParentID == "" && !sessions.IsDetachedAnnotation(entry.Kind) {
			entry.ParentID = *write.BranchTip
		}
		extra := make(map[string]json.RawMessage, len(entry.Extra)+1)
		for key, value := range entry.Extra {
			extra[key] = value
		}
		extra["command_id"] = quoted(command.ID)
		entry.Extra = extra
		return w.AppendExternalized(ctx, entry)
	case "Truncate":
		return w.TruncateWithCommand(ctx, write.TargetID, command.ID)
	default:
		return sessions.Entry{}, fmt.Errorf("unsupported history command %s", command.Kind)
	}
}

func writeTargetPresent(entries []sessions.Entry, write HistoryWrite) bool {
	if write.TargetID != "" {
		found := false
		for _, entry := range entries {
			if entry.ID == write.TargetID {
				found = true
				break
			}
		}
		if !found {
			return false
		}
	}
	if write.RunID != "" {
		found := false
		for _, entry := range entries {
			var id string
			_ = json.Unmarshal(entry.Extra["run_id"], &id)
			if entry.Kind == "run_start" && id == write.RunID {
				found = true
				break
			}
		}
		if !found {
			return false
		}
	}
	if write.BranchTip == nil && (write.Record.Kind != "post_chat_followup" || write.RunID == "") {
		return true
	}
	history := sessions.HistoryFromEntries(entries)
	if write.Record.Kind == "post_chat_followup" && write.RunID != "" {
		latest := sessions.ActiveBusinessRun(history)
		var current string
		if latest != nil {
			_ = json.Unmarshal(latest.Extra["run_id"], &current)
		}
		if current != write.RunID {
			return false
		}
		var followup struct {
			AssistantID string `json:"assistant_entry_id"`
		}
		_ = json.Unmarshal(write.Record.Extra["data"], &followup)
		if followup.AssistantID != "" {
			_, assistant := sessions.LatestRootExchangeIDs(history.ActiveBranchEntries())
			if assistant != followup.AssistantID {
				return false
			}
		}
	}
	if write.BranchTip == nil {
		return true
	}
	if commandBranchExact(write) {
		return history.ActiveBranch == *write.BranchTip
	}
	if *write.BranchTip == "" {
		return history.ActiveBranch == ""
	}
	for _, entry := range history.ActiveBranchEntries() {
		if !sessions.IsDetachedAnnotation(entry.Kind) && entry.ID == *write.BranchTip {
			return true
		}
	}
	return false
}

func commandBranchExact(write HistoryWrite) bool {
	return !sessions.IsDetachedAnnotation(write.Record.Kind)
}

// FilterChildImages records the smart-bid effect through the owning writer.
// Platform tools can instead return ChildImageFilter as a pending record.
func (h *RunHandle) FilterChildImages(ctx context.Context) (int, error) {
	entries, err := h.Entries()
	if err != nil {
		return 0, err
	}
	record, count := sessions.ChildImageFilter(entries)
	if count == 0 {
		return 0, nil
	}
	_, err = h.Append(ctx, record)
	return count, err
}
