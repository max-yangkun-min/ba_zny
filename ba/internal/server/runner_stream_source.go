package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/plan"
	"github.com/blade-hq/blade-agent/ba/internal/runnerstream"
)

type streamProjectionKey struct {
	after uint64
	scope runnerstream.Scope
}
type runnerStreamSource struct {
	reader   RunnerLogReader
	db       *sql.DB
	postgres bool
	children string
	cache    map[streamProjectionKey][]map[string]any
	timing   *streamTimings
}

func (s *runnerStreamSource) refreshRoot() (bool, error) {
	previous := len(s.reader.entries)
	replaced, err := s.reader.Refresh()
	if err != nil {
		return false, err
	}
	if !replaced {
		for _, entry := range s.reader.entries[previous:] {
			switch entry.Kind {
			case "rewind_marker", "truncate", "tool_result_archive":
				replaced = true
			case "compaction":
				replaced = replaced || entry.ID != ""
			}
		}
	}
	if s.cache == nil || len(s.reader.entries) != previous || replaced {
		s.cache = map[streamProjectionKey][]map[string]any{}
	}
	return replaced, nil
}

// RootMetadata returns an immutable snapshot. Projection materializes detached
// batches, so concurrent HTTP state checks never observe mutated tool contents.
func (s *runnerStreamSource) RootMetadata() (sessions.History, bool, error) {
	rebuilt, err := s.refreshRoot()
	if err != nil {
		return sessions.History{}, false, err
	}
	return sessions.HistoryFromEntries(s.reader.entries), rebuilt, nil
}

func (s *runnerStreamSource) Refresh(ctx context.Context) (bool, error) {
	replaced, err := s.refreshRoot()
	if err != nil {
		return false, err
	}
	children, err := streamChildVersion(s.reader.Workspace, s.reader.SessionID)
	if err != nil {
		return false, err
	}
	changed := s.children != "" && s.children != children
	if s.cache != nil && s.children != children {
		changed = true
	}
	if changed {
		s.reader.projections = nil
	}
	s.children = children
	if changed {
		s.cache = map[streamProjectionKey][]map[string]any{}
	}
	return replaced || changed, nil
}

func streamChildVersion(workspace, id string) (string, error) {
	path := filepath.Join(workspace, id, ".blade", "history", "subagents")
	var b strings.Builder
	err := filepath.WalkDir(path, func(path string, d fs.DirEntry, err error) error {
		if os.IsNotExist(err) {
			return nil
		}
		if err != nil {
			return err
		}
		if !d.IsDir() && strings.HasSuffix(path, ".jsonl") {
			info, err := d.Info()
			if err != nil {
				return err
			}
			fmt.Fprintf(&b, "%s:%d:%d;", path, info.Size(), info.ModTime().UnixNano())
		}
		return nil
	})
	return b.String(), err
}

// Closed reports the newest durable step/run boundary. A subscription that
// resumes from a cursor uses it to skip transient deltas it has already passed.
func (s *runnerStreamSource) Closed() uint64 { return s.reader.closed }

func (s *runnerStreamSource) Read(ctx context.Context, after uint64, scope runnerstream.Scope) ([]map[string]any, error) {
	key := streamProjectionKey{after, scope}
	if records, ok := s.cache[key]; ok {
		return records, nil
	}
	s.reader.IncludeContext, s.reader.StatusOnly = scope.Context, scope.Status
	records, err := s.reader.ReadCached(ctx, after)
	if err == nil {
		if scope.Status {
			for _, r := range records {
				events := []map[string]any{}
				for _, w := range r["events"].([]map[string]any) {
					switch w["type"] {
					case "chat:start", "chat:end", "chat:preparation", "session:updated", "workspace:changed", "system:error",
						"compaction:start", "compaction:end", "compaction:error", "compaction:abort":
						events = append(events, w)
					}
				}
				r["events"] = events
			}
		}
		s.observeDurable(records)
		if len(s.cache) >= 16 {
			clear(s.cache)
		}
		s.cache[key] = records
	}
	return records, err
}
func (s *runnerStreamSource) Project(event map[string]any, scope runnerstream.Scope) ([]map[string]any, error) {
	playback := ""
	if event["kind"] == "replay:playback" {
		p, _ := event["payload"].(map[string]any)
		playback, _ = p["type"].(string)
	}
	if scope.Status && playback != "replay:start" && playback != "replay:end" && playback != "replay:state" {
		return nil, nil
	}
	if !scope.Tokens && (event["kind"] == "llm_delta" || event["kind"] == "llm_reset" || playback == "llm:content:delta" || playback == "llm:thinking:delta" || playback == "llm:tool_call:arguments:delta") {
		return nil, nil
	}
	return s.reader.ProjectTemporary(event)
}
func (s *runnerStreamSource) State(ctx context.Context) (map[string]any, error) {
	var status string
	var raw sql.NullString
	err := s.db.QueryRowContext(ctx, "SELECT status,replay_state FROM sessions WHERE id="+sqlBind(s.postgres, 1), s.reader.SessionID).Scan(&status, &raw)
	if err != nil {
		return nil, err
	}
	history := sessions.HistoryFromEntries(s.reader.entries)
	runID, runStatus, seq := "", "created", uint64(0)
	if control := sessions.ActiveBusinessRun(history); control != nil {
		_ = json.Unmarshal(control.Extra["run_id"], &runID)
		runStatus, seq = sessions.BusinessRunStatus(*control), control.LogSeq
	}
	source := "runner"
	if replayOwnsState(history, status, raw, runID, runStatus, seq) {
		source = "replay"
	} else if status == "waiting_for_input" {
		status = publicWaitingStatus(history, json.RawMessage(raw.String))
	}
	return map[string]any{"source": source, "status": status,
		"active_plan": plan.ActivePlanFromRecords(history.ActiveBranchEntries()), "active_branch_tip": history.ActiveBranch}, nil
}
func runnerStreamAccess(reader *sessions.Reader) runnerstream.Access {
	return func(ctx context.Context, user, id string) (string, error) {
		row, err := reader.Get(ctx, id)
		if err != nil || row == nil {
			return "", err
		}
		if sessions.IsSessionOwner(row.UserID, user) {
			return "owner", nil
		}
		allowed, err := reader.Readable(ctx, id, user)
		if allowed {
			return "viewer", err
		}
		return "", err
	}
}
