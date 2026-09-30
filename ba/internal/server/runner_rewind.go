package server

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
)

// RewindRunnerSession queues Truncate when the owner holds the lock. The owner
// cancels automatic compaction before applying it at a paired boundary. If it
// released the lock before seeing the command, this caller drains the backlog.
// This helper is not registered on a production route before S1.
func RewindRunnerSession(ctx context.Context, workspace string, queue runner.Redis, sessionID, targetID string) (sessions.Entry, error) {
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return sessions.Entry{}, err
	}
	id := "rewind-" + hex.EncodeToString(nonce[:])
	writes := runner.HistoryWrites{Workspace: workspace, Queue: queue}
	entry, err := writes.Submit(ctx, sessionID, id, "Truncate", runner.HistoryWrite{TargetID: targetID})
	if err != nil {
		return entry, err
	}
	if entry.Kind != "" {
		return rewindWriteResult(entry)
	}
	ticker := time.NewTicker(50 * time.Millisecond)
	defer ticker.Stop()
	for {
		if err := writes.DrainIdle(ctx, sessionID); err != nil {
			return sessions.Entry{}, err
		}
		history, err := sessions.ReadRootHistoryAt(workspace, sessionID)
		if err != nil {
			return sessions.Entry{}, err
		}
		for _, entry := range history.Entries {
			var commandID string
			_ = json.Unmarshal(entry.Extra["command_id"], &commandID)
			if commandID == id {
				return rewindWriteResult(entry)
			}
		}
		select {
		case <-ctx.Done():
			return sessions.Entry{}, ctx.Err()
		case <-ticker.C:
		}
	}
}

func rewindWriteResult(entry sessions.Entry) (sessions.Entry, error) {
	if entry.Kind != "truncate" {
		return entry, errors.New("rewind target is no longer available")
	}
	return entry, nil
}
