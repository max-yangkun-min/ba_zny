package runner

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	contextprojection "github.com/blade-hq/blade-agent/ba/internal/runner/context"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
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

// DrainRunCommands applies user supplements only at a paired step boundary.
// A command for an ended run cannot leak into a later run on this session.
func (h *RunHandle) DrainRunCommands(ctx context.Context, runID, parentID string, acceptCancelCompaction bool) ([]sessions.Entry, bool, error) {
	if h == nil || h.writer == nil {
		return nil, false, errors.New("session is not owned")
	}
	messages, err := h.lease.Redis.readCommands(ctx, h.lease.SessionID)
	if err != nil {
		return nil, false, err
	}
	written := make([]sessions.Entry, 0)
	stopped := false
	for _, pending := range messages {
		if h.leaseLost() {
			return written, stopped, ErrLeaseLost
		}
		command := pending.Command
		if historyCommand(command.Kind) {
			entry, err := applyHistoryWrite(ctx, h.writer, command)
			if err != nil {
				return written, stopped, err
			}
			if entry.Kind == "truncate" || entry.Kind == "rewind_marker" {
				stopped = true
				h.rewound = true
			}
			if entry.ID != "" && entry.ID != parentID && !sessions.IsDetachedAnnotation(entry.Kind) {
				current, err := h.writer.Entries()
				if err != nil {
					return written, stopped, err
				}
				if sessions.HistoryFromEntries(current).ActiveBranch == entry.ID {
					written = append(written, entry)
					parentID = entry.ID
				}
			}
			if err := h.lease.Redis.AckCommand(ctx, h.lease.SessionID, pending.ID); err != nil {
				return written, stopped, err
			}
			if stopped {
				break
			}
			continue
		}
		if command.ID == "" || command.Kind == "" {
			return written, stopped, errors.New("command id and kind are required")
		}
		entries, err := h.writer.Entries()
		if err != nil {
			return written, stopped, err
		}
		seen := false
		for _, entry := range entries {
			var id string
			_ = json.Unmarshal(entry.Extra["command_id"], &id)
			if id == command.ID {
				seen = true
				break
			}
		}
		if seen {
			if err := h.lease.Redis.AckCommand(ctx, h.lease.SessionID, pending.ID); err != nil {
				return written, stopped, err
			}
			continue
		}
		var payload struct {
			RunID           string          `json:"run_id"`
			ClientRequestID string          `json:"client_request_id"`
			InputKind       string          `json:"input_kind"`
			ReceivedAt      string          `json:"received_at"`
			TimeZone        string          `json:"time_zone"`
			Message         json.RawMessage `json:"message"`
			TopicAssetRefs  json.RawMessage `json:"topic_asset_refs"`
			ContextSources  json.RawMessage `json:"context_sources"`
			Attachments     json.RawMessage `json:"context_attachments"`

			InputSource *sessions.InputSource `json:"input_source"`
		}
		if err := json.Unmarshal(command.Payload, &payload); err != nil {
			return written, stopped, err
		}
		if payload.RunID != runID {
			ended := false
			for _, entry := range entries {
				var id string
				_ = json.Unmarshal(entry.Extra["run_id"], &id)
				if (entry.Kind == "run_end" || entry.Kind == "run_rejected") && id == payload.RunID {
					ended = true
					break
				}
			}
			if !ended {
				continue
			}
			if command.Kind != "AppendInput" {
				if err := h.lease.Redis.AckCommand(ctx, h.lease.SessionID, pending.ID); err != nil {
					return written, stopped, err
				}
				continue
			}
		}
		if command.Kind == "CancelCompaction" && !acceptCancelCompaction {
			if err := h.lease.Redis.AckCommand(ctx, h.lease.SessionID, pending.ID); err != nil {
				return written, stopped, err
			}
			continue
		}
		var record sessions.Entry
		switch command.Kind {
		case "AppendInput":
			if len(payload.Message) == 0 || string(payload.Message) == "null" {
				return written, stopped, errors.New("AppendInput message is required")
			}
			var content any
			if err := json.Unmarshal(payload.Message, &content); err != nil {
				return written, stopped, err
			}
			if len(payload.TopicAssetRefs) > 0 {
				return written, stopped, errors.New("topic asset references require a new message, not AppendInput")
			}
			if h.PrepareInput != nil {
				content, err = h.PrepareInput(ctx, content)
				if err != nil {
					return written, stopped, err
				}
			}
			display := content
			if value, ok := content.(string); ok {
				content = "<user-supplement>" + value + "</user-supplement>"
			} else if parts, ok := content.([]any); ok {
				wrapped := make([]any, 0, len(parts)+2)
				wrapped = append(wrapped, map[string]any{"type": "text", "text": "<user-supplement>"})
				wrapped = append(wrapped, parts...)
				content = append(wrapped, map[string]any{"type": "text", "text": "</user-supplement>"})
			}
			input := map[string]any{"role": "user", "content": content, "_display_content": display, "client_request_id": payload.ClientRequestID}
			if len(payload.Attachments) > 0 {
				input["context_attachments"] = payload.Attachments
			}
			message, _ := json.Marshal(input)
			atoms := serverapi.ApplicationAttachmentAtoms(message)
			if len(payload.ContextSources) > 0 && h.InputContext != nil {
				sourceInput, _ := json.Marshal(map[string]any{"context_sources": payload.ContextSources, "client_request_id": payload.ClientRequestID, "received_at": payload.ReceivedAt, "time_zone": payload.TimeZone})
				dynamic, err := h.InputContext(ctx, sourceInput)
				if err != nil {
					return written, stopped, err
				}
				atoms = append(atoms, dynamic...)
			}
			if len(atoms) > 0 {
				history := sessions.HistoryFromEntries(entries)
				history.ActiveBranch = parentID
				contexts, err := contextprojection.Project(atoms, history)
				if err != nil {
					return written, stopped, err
				}
				for _, contextEntry := range contexts {
					contextEntry.ParentID = parentID
					entry, err := h.Append(ctx, contextEntry)
					if err != nil {
						return written, stopped, err
					}
					written = append(written, entry)
					parentID = entry.ID
				}
			}
			record = sessions.Entry{Kind: "message", ID: "supplement-" + command.ID, ParentID: parentID,
				LoopName: "root", Timestamp: time.Now().UTC().Format("2006-01-02T15:04:05.000000+00:00"), Message: message}
		case "StopRun", "CancelCompaction":
			stopped = true
			record = sessions.Entry{Kind: "run_command", ID: "stop-" + command.ID, ParentID: parentID, LoopName: "root"}
		default:
			return written, stopped, fmt.Errorf("unsupported session command %s", strings.TrimSpace(command.Kind))
		}
		record.Extra = map[string]json.RawMessage{"command_id": quoted(command.ID), "run_id": quoted(runID)}
		if command.Kind == "AppendInput" {
			record.Extra["input_run_id"] = quoted(runID)
			payload.InputSource.WriteTo(record.Extra)
			if len(payload.ContextSources) > 0 {
				record.Extra["context_sources"] = payload.ContextSources
			}
			if payload.ClientRequestID != "" {
				record.Extra["client_request_id"] = quoted(payload.ClientRequestID)
			}
			receivedAt := payload.ReceivedAt
			if receivedAt == "" {
				receivedAt = record.Timestamp
			}
			if receivedAt != "" {
				record.Extra["received_at"] = quoted(receivedAt)
			}
			if payload.TimeZone != "" {
				record.Extra["time_zone"] = quoted(payload.TimeZone)
			}
			if payload.InputKind != "" {
				record.Extra["input_kind"] = quoted(payload.InputKind)
			}
		}
		entry, err := h.Append(ctx, record)
		if err != nil {
			return written, stopped, err
		}
		if command.Kind == "AppendInput" {
			written = append(written, entry)
			parentID = entry.ID
		}
		if err := h.lease.Redis.AckCommand(ctx, h.lease.SessionID, pending.ID); err != nil {
			return written, stopped, err
		}
		if stopped {
			break
		}
	}
	return written, stopped, nil
}

// WatchStop notifies new input and cancels explicitly stopped work promptly. The paired boundary
// later acknowledges the command and persists its decision. Return the exact
// observed stop so terminal error paths can persist it without draining input.
func (h *RunHandle) WatchStop(ctx context.Context, runID string, isCompacting func() bool, cancel func(), onInput ...func(string)) *PendingCommand {
	seenInputs := map[string]bool{}
	ticker := time.NewTicker(200 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
		}
		commands, err := h.lease.Redis.readCommands(ctx, h.lease.SessionID)
		if err != nil {
			continue
		}
		for _, pending := range commands {
			if pending.Command.Kind == "AppendInput" && !seenInputs[pending.Command.ID] {
				var input struct {
					RunID string `json:"run_id"`
				}
				if json.Unmarshal(pending.Command.Payload, &input) == nil && input.RunID == runID {
					seenInputs[pending.Command.ID] = true
					for _, notify := range onInput {
						notify(pending.Command.ID)
					}
				}
			}
			if pending.Command.Kind != "StopRun" && pending.Command.Kind != "CancelCompaction" && pending.Command.Kind != "Truncate" {
				continue
			}
			if (pending.Command.Kind == "CancelCompaction" || pending.Command.Kind == "Truncate") && (isCompacting == nil || !isCompacting()) {
				continue
			}
			var payload struct {
				RunID string `json:"run_id"`
			}
			if json.Unmarshal(pending.Command.Payload, &payload) == nil && (payload.RunID == runID || pending.Command.Kind == "Truncate") {
				cancel()
				if pending.Command.Kind != "Truncate" {
					return &pending
				}
				return nil
			}
		}
	}
}

// RecordObservedStop persists only the command that already cancelled work.
// The caller must join WatchStop before calling this with its returned command.
func (h *RunHandle) RecordObservedStop(ctx context.Context, pending PendingCommand) error {
	if h == nil || h.writer == nil {
		return errors.New("session is not owned")
	}
	var payload struct {
		RunID string `json:"run_id"`
	}
	if pending.ID == "" || (pending.Command.Kind != "StopRun" && pending.Command.Kind != "CancelCompaction") ||
		json.Unmarshal(pending.Command.Payload, &payload) != nil || payload.RunID != h.runID {
		return errors.New("observed stop does not match owned run")
	}
	return h.applyCommand(ctx, pending, func(command Command) (sessions.Entry, error) {
		entries, err := h.writer.Entries()
		if err != nil {
			return sessions.Entry{}, err
		}
		return sessions.Entry{Kind: "run_command", ID: "stop-" + command.ID,
			ParentID: sessions.HistoryFromEntries(entries).ActiveBranch, LoopName: "root",
			Extra: map[string]json.RawMessage{"run_id": quoted(h.runID)}}, nil
	})
}

func (h *RunHandle) applyCommand(ctx context.Context, msg PendingCommand, build func(Command) (sessions.Entry, error)) error {
	if h.leaseLost() {
		return ErrLeaseLost
	}
	if historyCommand(msg.Command.Kind) {
		if _, err := applyHistoryWrite(ctx, h.writer, msg.Command); err != nil {
			return err
		}
		return h.lease.Redis.AckCommand(ctx, h.lease.SessionID, msg.ID)
	}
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
