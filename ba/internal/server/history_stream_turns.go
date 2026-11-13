package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/observability"
	"github.com/blade-hq/blade-agent/ba/internal/runnerstream"
	"github.com/blade-hq/blade-agent/ba/internal/socketiogateway"
)

type streamTurnsFallback struct {
	workspace string
	entries   []sessions.Entry
}

// useStreamTurns shares the existing actor-owned reducer, never an HTTP cache.
// Detach only the selected page before releasing the actor. When independent
// child logs or externalized result files exist, capture only a detached root
// record snapshot inside the actor and read/project those files outside it so
// live streaming and state queries are never blocked by disk I/O.
func (h *HistoryHandler) useStreamTurns(gateway *socketiogateway.Gateway) {
	h.sharedTurns = func(ctx context.Context, id string, includeContext bool, selectPage projectedTurnPage) (SessionTurnsPage, error) {
		value, err := gateway.QuerySession(ctx, id, func(source runnerstream.Source) (any, bool, error) {
			started := time.Now()
			defer func() { observability.Stage("history_turns_actor", time.Since(started)) }()
			s := source.(*runnerStreamSource)
			changed, err := s.Refresh(ctx)
			if errors.Is(err, sessions.ErrLegacySessionLayout) {
				page, pageErr := selectPage(HistorySnapshot{}, []projections.TurnProjection{})
				if pageErr != nil {
					return nil, false, pageErr
				}
				return page, false, nil
			}
			if err != nil {
				return nil, false, err
			}
			if s.children != "" || historyHasExternalContent(s.reader.entries) {
				return streamTurnsFallback{
					workspace: s.reader.Workspace,
					entries:   sessions.CloneEntries(s.reader.entries),
				}, changed, nil
			}
			snapshot := snapshotFromEntries(s.reader.entries)
			turns := []projections.TurnProjection{}
			s.reader.IncludeContext, s.reader.StatusOnly = includeContext, false
			// A cancelled HTTP reader must not discard a shared build.
			p, _, buildErr := s.reader.currentProjection(context.WithoutCancel(ctx))
			if buildErr != nil {
				return nil, changed, buildErr
			}
			if p.reducer != nil {
				turns = p.reducer.Turns()
			}
			page, err := selectPage(snapshot, turns)
			if err != nil {
				return nil, changed, err
			}
			page.Turns = projections.DetachTurns(page.Turns)
			return page, changed, nil
		})
		if err != nil {
			return SessionTurnsPage{}, err
		}
		if fb, ok := value.(streamTurnsFallback); ok {
			reader := RunnerLogReader{Workspace: fb.workspace, SessionID: id}
			entries, readErr := reader.materialized(fb.entries)
			if readErr != nil {
				return SessionTurnsPage{}, readErr
			}
			full, readErr := sessions.ReadHistoryWithRootAt(fb.workspace, id, entries)
			if readErr != nil {
				return SessionTurnsPage{}, readErr
			}
			snapshot := snapshotFromEntries(full.Entries)
			snapshot.Subagents = full.Subagents
			branch, branchErr := branchEntries(snapshot.Entries, snapshot.ActiveBranch)
			if branchErr != nil {
				return SessionTurnsPage{}, branchErr
			}
			turns, projErr := h.projectSnapshot(ctx, snapshot, branch, includeContext)
			if projErr != nil {
				return SessionTurnsPage{}, projErr
			}
			return selectPage(snapshot, turns)
		}
		return value.(SessionTurnsPage), nil
	}
}

func historyHasExternalContent(entries []sessions.Entry) bool {
	for _, entry := range entries {
		if !bytes.Contains(entry.Message, []byte("__FILE__:")) {
			continue
		}
		var message struct {
			Content string `json:"content"`
		}
		if json.Unmarshal(entry.Message, &message) == nil && strings.HasPrefix(message.Content, "__FILE__:") {
			return true
		}
	}
	return false
}
