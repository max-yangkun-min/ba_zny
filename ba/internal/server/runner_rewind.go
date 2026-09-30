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

// RewindRunnerSession is the runner-owned rewind sequence used by the P9
// public route. A compactor holds the same history lock as the run, so request
// cancellation before acquiring that lock and truncating the branch.
func RewindRunnerSession(ctx context.Context, workspace string, queue runner.Redis, sessionID, targetID string) (sessions.Entry, error) {
	writer, err := sessions.OpenWriter(workspace, sessionID, queue.Publisher(sessionID))
	if err == nil {
		defer writer.Close()
		return writer.TruncateTo(ctx, targetID)
	}
	if !errors.Is(err, sessions.ErrHistoryBusy) {
		return sessions.Entry{}, err
	}
	// The file lock, rather than the expiring Redis lease, proves that a
	// compactor may still append to the branch we are about to truncate.
	{
		history, err := sessions.ReadRootHistoryAt(workspace, sessionID)
		if err != nil {
			return sessions.Entry{}, err
		}
		for index := len(history.Entries) - 1; index >= 0; index-- {
			entry := history.Entries[index]
			if entry.Kind != "run_start" {
				continue
			}
			var runID string
			if json.Unmarshal(entry.Extra["run_id"], &runID) != nil || runID == "" {
				break
			}
			var nonce [16]byte
			if _, err := rand.Read(nonce[:]); err != nil {
				return sessions.Entry{}, err
			}
			payload, _ := json.Marshal(map[string]string{"run_id": runID})
			_, err = queue.SendCommand(ctx, sessionID, runner.Command{
				ID: "rewind-" + hex.EncodeToString(nonce[:]), Kind: "CancelCompaction", Payload: payload,
			})
			if err != nil {
				return sessions.Entry{}, err
			}
			break
		}
	}
	ticker := time.NewTicker(50 * time.Millisecond)
	defer ticker.Stop()
	for {
		writer, err := sessions.OpenWriter(workspace, sessionID, queue.Publisher(sessionID))
		if err == nil {
			defer writer.Close()
			return writer.TruncateTo(ctx, targetID)
		}
		if !errors.Is(err, sessions.ErrHistoryBusy) {
			return sessions.Entry{}, err
		}
		select {
		case <-ctx.Done():
			return sessions.Entry{}, ctx.Err()
		case <-ticker.C:
		}
	}
}
