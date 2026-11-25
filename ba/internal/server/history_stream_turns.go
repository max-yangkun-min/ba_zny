package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/observability"
	"github.com/blade-hq/blade-agent/ba/internal/runnerstream"
	"github.com/blade-hq/blade-agent/ba/internal/socketiogateway"
	"golang.org/x/sync/singleflight"
)

type coldTurnsProjection struct {
	snapshot HistorySnapshot
	turns    []projections.TurnProjection
}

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
	var cold singleflight.Group
	h.sharedTurns = func(ctx context.Context, id string, includeContext bool, before *string, limit int, selectPage projectedTurnPage) (SessionTurnsPage, error) {
		value, found, err := gateway.QueryExistingSession(ctx, id, func(source runnerstream.Source) (any, bool, error) {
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
		if !found {
			projector, _ := h.projector.(BuilderProjector)
			_, basicMode := h.mode.(BasicModeResolver)
			if loader, ok := h.loader.(interface {
				readColdTurnsPage(context.Context, string, *string, int) (sessions.DisplayHistory, bool, error)
			}); ok && projector.supportsDisplayRefs && basicMode && limit > 0 {
				display, available, _ := loader.readColdTurnsPage(ctx, id, before, limit)
				if available {
					snapshot := HistorySnapshot{ActiveBranch: display.ActiveBranch, display: &display}
					turns, projectErr := h.projectSnapshot(ctx, snapshot, nil, includeContext)
					if projectErr == nil {
						page, pageErr := selectPage(snapshot, turns)
						if pageErr == nil {
							return page, nil
						}
					}
				}
				if err := ctx.Err(); err != nil {
					return SessionTurnsPage{}, err
				}
			}
			loader, ok := h.loader.(interface {
				loadColdTurns(context.Context, string, bool, *HistoryHandler) (coldTurnsProjection, error)
				coldTurnsVersion(context.Context, string) (string, error)
			})
			if !ok {
				snapshot, err := h.loader.Load(ctx, id)
				if err != nil {
					return SessionTurnsPage{}, err
				}
				return h.selectColdTurns(ctx, snapshot, includeContext, selectPage)
			}
			version, err := loader.coldTurnsVersion(ctx, id)
			if errors.Is(err, sessions.ErrLegacySessionLayout) {
				return selectPage(HistorySnapshot{}, []projections.TurnProjection{})
			}
			if err != nil {
				return SessionTurnsPage{}, err
			}
			key := fmt.Sprintf("%s:%t:%s", id, includeContext, version)
			select {
			case result := <-cold.DoChan(key, func() (any, error) {
				return loader.loadColdTurns(context.WithoutCancel(ctx), id, includeContext, h)
			}):
				if result.Err != nil {
					return SessionTurnsPage{}, result.Err
				}
				projection := result.Val.(coldTurnsProjection)
				return selectPage(projection.snapshot, projection.turns)
			case <-ctx.Done():
				return SessionTurnsPage{}, ctx.Err()
			}
		}
		switch result := value.(type) {
		case streamTurnsFallback:
			reader := RunnerLogReader{Workspace: result.workspace, SessionID: id}
			entries, err := reader.materialized(result.entries)
			if err != nil {
				return SessionTurnsPage{}, err
			}
			full, err := sessions.ReadHistoryWithRootAt(result.workspace, id, entries)
			if err != nil {
				return SessionTurnsPage{}, err
			}
			snapshot := snapshotFromEntries(full.Entries)
			snapshot.Subagents = full.Subagents
			return h.selectColdTurns(ctx, snapshot, includeContext, selectPage)
		default:
			return value.(SessionTurnsPage), nil
		}
	}
}

func (l FileHistoryLoader) readColdTurnsPage(ctx context.Context, id string, before *string, limit int) (sessions.DisplayHistory, bool, error) {
	return l.Projection.ReadTurnsPageEntries(ctx, l.Workspace, id, before, limit)
}

func (l FileHistoryLoader) coldTurnsVersion(ctx context.Context, id string) (string, error) {
	root, err := sessions.RootProjectionVersion(ctx, l.Workspace, id)
	if err != nil {
		return "", err
	}
	children, err := streamChildVersion(l.Workspace, id)
	return root + "\n" + children, err
}

func (l FileHistoryLoader) loadColdTurns(ctx context.Context, id string, includeContext bool, h *HistoryHandler) (coldTurnsProjection, error) {
	entries, _, _, _, err := sessions.ReadRootProjectionEntriesAfterAt(ctx, l.Workspace, id, 0, 0, "")
	if errors.Is(err, sessions.ErrLegacySessionLayout) {
		return coldTurnsProjection{turns: []projections.TurnProjection{}}, nil
	}
	if err != nil {
		return coldTurnsProjection{}, err
	}
	full, err := sessions.ReadHistoryWithRootAt(l.Workspace, id, entries)
	if err != nil {
		return coldTurnsProjection{}, err
	}
	snapshot := snapshotFromEntries(full.Entries)
	snapshot.Subagents = full.Subagents
	branch, err := branchEntries(snapshot.Entries, snapshot.ActiveBranch)
	if err != nil {
		return coldTurnsProjection{}, err
	}
	if err := l.materializeColdRoot(id, &snapshot, branch); err != nil {
		return coldTurnsProjection{}, err
	}
	turns, err := h.projectSnapshot(ctx, snapshot, branch, includeContext)
	return coldTurnsProjection{snapshot, turns}, err
}

func (l FileHistoryLoader) materializeColdRoot(id string, snapshot *HistorySnapshot, branch []sessions.Entry) error {
	type identity struct {
		id, loop, parent, kind string
		seq                    uint64
	}
	key := func(e sessions.Entry) identity {
		var seq uint64
		if e.HasStoredLogSeq() {
			seq = e.LogSeq
		}
		return identity{e.ID, e.LoopName, e.ParentID, e.Kind, seq}
	}
	active := make(map[identity]bool, len(branch))
	for _, entry := range branch {
		active[key(entry)] = true
	}
	for _, entry := range snapshot.Entries {
		child := entry.LoopName != "" && entry.LoopName != "root"
		if (!child && !sessions.IsCompactionAnnotation(entry)) || len(entry.Message) == 0 || active[key(entry)] {
			continue
		}
		// Idless compactions and inline child messages can also belong to
		// the selected history. Resolve their association before opening files.
		input, err := snapshotHistoryInput(*snapshot, true)
		if err != nil {
			return err
		}
		for _, record := range input.SelectedEntries() {
			entryID, _ := record["id"].(string)
			loop, _ := record["loop_name"].(string)
			parent, _ := record["parent_id"].(string)
			kind, _ := record["kind"].(string)
			seq, _ := record["log_seq"].(json.Number)
			logSeq, _ := strconv.ParseUint(string(seq), 10, 64)
			active[identity{entryID, loop, parent, kind, logSeq}] = true
		}
		break
	}
	var selected []sessions.Entry
	var positions []int
	for i, entry := range snapshot.Entries {
		if len(entry.Message) > 0 && active[key(entry)] {
			selected = append(selected, entry)
			positions = append(positions, i)
		}
	}
	if err := sessions.MaterializeRootEntriesAt(l.Workspace, id, selected); err != nil {
		return err
	}
	materialized := make(map[identity]sessions.Entry, len(selected))
	for i, pos := range positions {
		entry := selected[i]
		materialized[key(entry)] = entry
		snapshot.Entries[pos] = entry
	}
	for i, entry := range branch {
		if value, ok := materialized[key(entry)]; ok {
			branch[i] = value
		}
	}
	return nil
}

func (h *HistoryHandler) selectColdTurns(ctx context.Context, snapshot HistorySnapshot, includeContext bool, selectPage projectedTurnPage) (SessionTurnsPage, error) {
	branch, err := branchEntries(snapshot.Entries, snapshot.ActiveBranch)
	if err != nil {
		return SessionTurnsPage{}, err
	}
	turns, err := h.projectSnapshot(ctx, snapshot, branch, includeContext)
	if err != nil {
		return SessionTurnsPage{}, err
	}
	return selectPage(snapshot, turns)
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
