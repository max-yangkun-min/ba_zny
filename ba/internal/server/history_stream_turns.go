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

// useStreamTurns shares the existing actor-owned reducer, never an HTTP cache.
// Detach only the selected page before releasing the actor. Encoding a large
// located window must not block live records or another request to this actor.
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
			snapshot := snapshotFromEntries(s.reader.entries)
			turns := []projections.TurnProjection{}
			if s.children != "" || historyHasExternalContent(s.reader.entries) {
				// Child logs and external bodies can change independently of
				// the root journal. Read those dependencies afresh, reusing
				// only the actor's validated root records, not its reducer.
				entries, readErr := s.reader.materialized(s.reader.entries)
				if readErr != nil {
					return nil, changed, readErr
				}
				full, readErr := sessions.ReadHistoryWithRootAt(s.reader.Workspace, id, entries)
				if readErr != nil {
					return nil, changed, readErr
				}
				snapshot = snapshotFromEntries(full.Entries)
				snapshot.Subagents = full.Subagents
				branch, branchErr := branchEntries(snapshot.Entries, snapshot.ActiveBranch)
				if branchErr != nil {
					return nil, changed, branchErr
				}
				turns, err = h.projectSnapshot(ctx, snapshot, branch, includeContext)
			} else {
				s.reader.IncludeContext, s.reader.StatusOnly = includeContext, false
				// A cancelled HTTP reader must not discard a shared build.
				p, _, buildErr := s.reader.currentProjection(context.WithoutCancel(ctx))
				err = buildErr
				if err == nil && p.reducer != nil {
					turns = p.reducer.Turns()
				}
			}
			if err != nil {
				return nil, changed, err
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
		return value.(SessionTurnsPage), nil
	}
}

func historyHasExternalContent(entries []sessions.Entry) bool {
	for _, entry := range entries {
		// Escaped spellings must still go through the decoder. This is a
		// necessary syntax check, not a guess about a file's freshness.
		if !bytes.Contains(entry.Message, []byte("__FILE__:")) && !bytes.Contains(entry.Message, []byte(`\u`)) {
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
