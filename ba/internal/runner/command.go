package runner

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

// ApplyCommands reads this handle's stream, appends resulting records, then
// acknowledges each delivery. The callback only builds a record; external
// effects belong to the later agent loop consuming that record.
func (h *RunHandle) ApplyCommands(ctx context.Context, build func(Command) (sessions.Entry, error)) error {
	if h == nil || h.writer == nil {
		return errors.New("session is not owned")
	}
	for {
		messages, err := h.lease.Redis.readCommands(ctx, h.lease.SessionID)
		if err != nil {
			return err
		}
		if len(messages) == 0 {
			return nil
		}
		for _, msg := range messages {
			if err := h.applyCommand(ctx, msg, build); err != nil {
				return err
			}
		}
	}
}

func (h *RunHandle) applyCommand(ctx context.Context, msg PendingCommand, build func(Command) (sessions.Entry, error)) error {
	if msg.Command.ID == "" || msg.Command.Kind == "" {
		return errors.New("command id and kind are required")
	}
	entries, err := h.writer.Entries()
	if err != nil {
		return err
	}
	for _, entry := range entries {
		var id string
		_ = json.Unmarshal(entry.Extra["command_id"], &id)
		if id == msg.Command.ID {
			return h.lease.Redis.AckCommand(ctx, h.lease.SessionID, msg.ID)
		}
	}
	entry, err := build(msg.Command)
	if err != nil {
		return err
	}
	if entry.Extra == nil {
		entry.Extra = map[string]json.RawMessage{}
	}
	entry.Extra["command_id"] = quoted(msg.Command.ID)
	_, err = h.Append(ctx, entry)
	if err != nil {
		return err
	}
	return h.lease.Redis.AckCommand(ctx, h.lease.SessionID, msg.ID)
}
