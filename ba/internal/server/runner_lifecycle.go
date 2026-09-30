package server

import (
	"context"
	"encoding/json"
	"errors"
	"sort"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/consumer"
)

// WithIdleRunnerSessions protects the action itself, not just a prior probe.
// For a shared user sandbox pass every session of that user. S1 calls this
// from the reaper/workspace cleanup; the current production reaper is unchanged.
func WithIdleRunnerSessions(workspace string, sessionIDs []string, action func() error) (bool, error) {
	ids := append([]string(nil), sessionIDs...)
	sort.Strings(ids)
	var guards []*sessions.HistoryGuard
	defer func() {
		for _, g := range guards {
			_ = g.Close()
		}
	}()
	previous := ""
	for i, sid := range ids {
		if i > 0 && sid == previous {
			continue
		}
		previous = sid
		g, err := sessions.TryHistoryGuard(workspace, sid)
		if errors.Is(err, sessions.ErrHistoryBusy) {
			return false, nil
		}
		if err != nil {
			return false, err
		}
		guards = append(guards, g)
	}
	return true, action()
}

type orphanObservation struct {
	runID string
	since time.Time
}

// RunnerMaintenance is owned by the daemon worker, called explicitly by S1.
// It starts no goroutines and never uses Redis leases to decide ownership.
type RunnerMaintenance struct {
	Consumer consumer.Consumer
	Writes   runner.HistoryWrites
	absent   map[string]orphanObservation
}

func (m *RunnerMaintenance) DrainIdle(ctx context.Context) error {
	rows, err := m.Consumer.DB.QueryContext(ctx, `SELECT id FROM sessions`)
	if err != nil {
		return err
	}
	var ids []string
	for rows.Next() {
		var sid string
		if err = rows.Scan(&sid); err != nil {
			rows.Close()
			return err
		}
		ids = append(ids, sid)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return err
	}
	var failures []error
	for _, sid := range ids {
		if err = m.Writes.DrainIdle(ctx, sid); err != nil {
			failures = append(failures, err)
		}
	}
	return errors.Join(failures...)
}

const orphanMessage = "服务暂时不可用，任务已暂停，恢复后可点继续"

func (m *RunnerMaintenance) DetectOrphans(ctx context.Context, now time.Time) (int, error) {
	rows, err := m.Consumer.DB.QueryContext(ctx, `SELECT s.id FROM sessions s LEFT JOIN session_runtime r ON r.session_id=s.id WHERE s.status='running' AND (r.runtime_type IS NULL OR r.runtime_type IN ('sandbox','daemon'))`)
	if err != nil {
		return 0, err
	}
	var ids []string
	for rows.Next() {
		var sid string
		if err = rows.Scan(&sid); err != nil {
			rows.Close()
			return 0, err
		}
		ids = append(ids, sid)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return 0, err
	}
	if m.absent == nil {
		m.absent = map[string]orphanObservation{}
	}
	seen := map[string]bool{}
	count := 0
	var failures []error
	for _, sid := range ids {
		seen[sid] = true
		// Open is R2's nonblocking lock + drain. Keep it through the final status
		// check and both writes so a new run cannot begin in the observed gap.
		w, err := m.Writes.Open(ctx, sid)
		if errors.Is(err, sessions.ErrHistoryBusy) {
			delete(m.absent, sid)
			continue
		}
		if err != nil {
			delete(m.absent, sid)
			failures = append(failures, err)
			continue
		}
		err = func() error {
			defer w.Close()
			if err := m.Consumer.Consume(ctx, sid); err != nil {
				return err
			}
			history, err := sessions.ReadRootMetadataAt(m.Consumer.Workspace, sid)
			if err != nil {
				return err
			}
			latest := sessions.ActiveBusinessRun(history)
			if latest == nil || latest.Kind != "run_start" {
				delete(m.absent, sid)
				return nil
			}
			var rid string
			_ = json.Unmarshal(latest.Extra["run_id"], &rid)
			if rid == "" {
				delete(m.absent, sid)
				return nil
			}
			observed, ok := m.absent[sid]
			if !ok || observed.runID != rid {
				m.absent[sid] = orphanObservation{rid, now}
				return nil
			}
			if now.Sub(observed.since) < 2*time.Minute {
				return nil
			}
			// Stable message ID covers a crash after the hint but before run_end.
			hintID := "orphan:" + rid
			exists := false
			for _, e := range history.Entries {
				if e.ID == hintID {
					exists = true
					break
				}
			}
			if !exists {
				message, _ := json.Marshal(map[string]string{"role": "system", "content": orphanMessage})
				if _, err = w.Append(ctx, sessions.Entry{Kind: "message", ID: hintID, ParentID: history.ActiveBranch, Message: message}); err != nil {
					return err
				}
			}
			end, _ := sessions.RunEndEntry(rid, sessions.RunOutcome{Status: "interrupted", FinishReason: "runner_unavailable"})
			if _, err = w.Append(ctx, end); err != nil {
				return err
			}
			if err = m.Consumer.Consume(ctx, sid); err != nil {
				return err
			}
			delete(m.absent, sid)
			count++
			return nil
		}()
		if err != nil {
			failures = append(failures, err)
		}
	}
	for sid := range m.absent {
		if !seen[sid] {
			delete(m.absent, sid)
		}
	}
	return count, errors.Join(failures...)
}
