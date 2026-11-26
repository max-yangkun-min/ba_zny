package sessions

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"slices"
	"strings"
	"unicode/utf8"
)

// DisplayHistory contains reducer input and the session-wide metadata needed
// to produce a page without projecting the omitted prefix.
type DisplayHistory struct {
	Entries, Annotations, RunControls []Entry
	ActiveBranch, CurrentMode         string
	SequenceOffset                    int
	HasPrefix                         bool
	ClosedLogSeq                      uint64
	JournalBytes                      int64 // Offset reads, excluding index catch-up.
}

type displayRef struct {
	messagePosition
	kind, key, data string
}

func (p *HistoryProjection) withDisplaySnapshot(ctx context.Context, workspace, id, unsafeKind string, read func(*os.File, historyOpenFunc, historyProjectionState) error) (bool, error) {
	if p == nil {
		return false, nil
	}
	found := false
	err := p.withSnapshot(ctx, workspace, id, nil, true, func(f *os.File, open historyOpenFunc, state historyProjectionState) error {
		found = false
		if state.partialTail != 0 || state.messageError != "" {
			return errProjectionUnavailable
		}
		children, err := hasSubagentLogs(workspace, id)
		if err != nil || children {
			return errProjectionUnavailable
		}
		var unsafe bool
		if err := p.db.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM session_history_query_refs
WHERE session_id=$1 AND ref_kind=$2 AND ref_key='')
OR EXISTS (SELECT 1 FROM session_history_query_refs WHERE session_id=$1 AND ref_kind='turn_active_id'
GROUP BY ref_key HAVING COUNT(*)>1)`, id, unsafeKind).Scan(&unsafe); err != nil {
			return projectionDBError(id, err)
		}
		if unsafe {
			return errProjectionUnavailable
		}
		if err := read(f, open, state); err != nil {
			return err
		}
		children, err = hasSubagentLogs(workspace, id)
		if err != nil || children {
			return errProjectionUnavailable
		}
		found = true
		return nil
	})
	if errors.Is(err, errProjectionUnavailable) {
		return false, nil
	}
	return found && err == nil, err
}

// ReadTurnIndexEntries does not reopen assistant text or context payloads.
// Assistant identities are needed for detached followups and both kinds can
// separate an answer marker from an otherwise identical user message.
func (p *HistoryProjection) ReadTurnIndexEntries(ctx context.Context, workspace, id string) (history DisplayHistory, found bool, err error) {
	found, err = p.withDisplaySnapshot(ctx, workspace, id, "turn_index_unsafe", func(f *os.File, open historyOpenFunc, state historyProjectionState) error {
		history = DisplayHistory{ActiveBranch: state.messageTip}
		refs, err := p.displayRefs(ctx, id, `SELECT line_seq, byte_offset, byte_len, ref_kind, ref_key, run_id
FROM session_history_query_refs WHERE session_id=$1 AND (
ref_kind IN ('turn_index_node','turn_index_assistant','turn_index_context','turn_index_workspace')
OR (ref_kind='turn_annotation' AND run_id='post_chat_followup' AND ref_key IN
(SELECT ref_key FROM session_history_query_refs WHERE session_id=$1 AND ref_kind='turn_index_assistant')))
ORDER BY line_seq`, id)
		if err != nil {
			return err
		}
		compactions, err := p.displayCompactionRefs(ctx, id)
		if err != nil {
			return err
		}
		refs = append(refs, compactions...)
		slices.SortFunc(refs, func(a, b displayRef) int { return a.line - b.line })
		followups := make(map[string]bool)
		for _, ref := range refs {
			if ref.kind == "turn_annotation" {
				followups[ref.key] = true
			}
		}
		needsSeparator := false
		for _, ref := range refs {
			switch ref.kind {
			case "turn_index_assistant":
				if !needsSeparator && !followups[ref.key] {
					continue
				}
				needsSeparator = false
				history.Entries = append(history.Entries, Entry{Kind: "message", ID: ref.key, Message: json.RawMessage(`{"role":"assistant"}`)})
			case "turn_index_context":
				if !needsSeparator {
					continue
				}
				entry := Entry{Kind: "context", ID: ref.key}
				if err := json.Unmarshal([]byte(ref.data), &entry.Extra); err != nil {
					return ErrPathChanged
				}
				history.Entries = append(history.Entries, entry)
			case "turn_index_workspace":
				history.Entries = append(history.Entries, Entry{Kind: "workspace_change", ID: ref.key})
			case "run_start", "run_end":
				runID, _ := json.Marshal(ref.key)
				history.Entries = append(history.Entries, Entry{Kind: ref.kind, Extra: map[string]json.RawMessage{"run_id": runID, "compaction_run": json.RawMessage("true")}})
			case "tool_result_archive":
				data, _ := json.Marshal(map[string]string{"compaction_id": ref.key})
				history.Entries = append(history.Entries, Entry{Kind: "tool_result_archive", Extra: map[string]json.RawMessage{"data": data}})
			default:
				entry, err := history.readRef(ctx, f, state, ref)
				if err != nil {
					return err
				}
				switch ref.kind {
				case "turn_annotation":
					if entry.Kind != "post_chat_followup" {
						return ErrPathChanged
					}
					history.Annotations = append(history.Annotations, entry)
					continue
				case "turn_index_node":
					if entry.ID != ref.key {
						return ErrPathChanged
					}
				case "compaction":
					if entry.Kind != ref.kind {
						return ErrPathChanged
					}
				}
				history.Entries = append(history.Entries, entry)
				if entry.Kind == "ask_user_answer" {
					needsSeparator = true
				}
			}
		}
		return materializeExternalEntriesWithContext(ctx, open, history.Entries, true)
	})
	return history, found, err
}

// ReadTurnsPageEntries expands the requested turn range to root user
// boundaries. The leading boundary preserves plugin evidence and the next
// user clears the reducer's implicit last-assistant question handling.
func (p *HistoryProjection) ReadTurnsPageEntries(ctx context.Context, workspace, id string, before *string, limit int) (history DisplayHistory, found bool, err error) {
	if limit <= 0 {
		return history, false, nil
	}
	found, err = p.withDisplaySnapshot(ctx, workspace, id, "turn_page_unsafe", func(f *os.File, open historyOpenFunc, state historyProjectionState) error {
		history = DisplayHistory{ActiveBranch: state.messageTip}
		const nodes = " FROM session_history_query_refs WHERE session_id=$1 AND ref_kind='turn_page_node'"
		compactions, err := p.displayCompactionRefs(ctx, id)
		if err != nil {
			return err
		}
		end := int(state.version.size) // Greater than any physical line number.
		cursor := end
		if before != nil {
			if *before == "" {
				return errProjectionUnavailable
			}
			if compactionID, ok := strings.CutPrefix(*before, "compaction:"); ok {
				for _, ref := range compactions {
					if ref.key == compactionID && ref.data != "maintenance_end" {
						cursor = ref.line
						break
					}
				}
			}
			if cursor == end {
				err := p.db.QueryRowContext(ctx, "SELECT MIN(line_seq)"+nodes+" AND ref_key=$2", id, *before).Scan(&cursor)
				if err != nil {
					return errProjectionUnavailable
				}
			}
		}
		var first int
		err = p.db.QueryRowContext(ctx, "SELECT COALESCE(MIN(line_seq),0) FROM (SELECT line_seq"+nodes+
			" AND line_seq<$2 AND response_group=1 ORDER BY line_seq DESC LIMIT $3) page", id, cursor, limit).Scan(&first)
		if err != nil {
			return projectionDBError(id, err)
		}
		var lower, upper int
		err = p.db.QueryRowContext(ctx, "SELECT COALESCE(MAX(line_seq),0)"+nodes+
			" AND line_seq<$2 AND is_answer=1", id, first).Scan(&lower)
		if err != nil {
			return projectionDBError(id, err)
		}
		err = p.db.QueryRowContext(ctx, "SELECT COALESCE(MIN(line_seq),$3)"+nodes+
			" AND line_seq>$2 AND is_answer=1", id, cursor, end).Scan(&upper)
		if err != nil {
			return projectionDBError(id, err)
		}
		var earlier int
		err = p.db.QueryRowContext(ctx, "SELECT COALESCE(SUM(response_order),0), COALESCE(SUM(response_group),0)"+nodes+
			" AND line_seq<$2", id, lower).Scan(&history.SequenceOffset, &earlier)
		if err != nil {
			return projectionDBError(id, err)
		}
		history.HasPrefix = earlier > 0
		// A compaction start and its updates belong together: the reducer
		// replaces the original turn and reuses the sequence of an open start.
		lastCompaction := make(map[string]displayRef)
		var pageCompactions []displayRef
		window := func(line int) int {
			switch {
			case line < lower:
				return -1
			case line > upper:
				return 1
			default:
				return 0
			}
		}
		for _, ref := range compactions {
			previous, seen := lastCompaction[ref.key]
			if seen && window(previous.line) != window(ref.line) {
				return errProjectionUnavailable
			}
			lastCompaction[ref.key] = ref
			if ref.line < lower {
				history.HasPrefix = history.HasPrefix || ref.data != "maintenance_end"
				if !seen || previous.data != "start" {
					history.SequenceOffset++
				}
			} else if ref.line <= upper {
				pageCompactions = append(pageCompactions, ref)
			}
		}
		if !history.HasPrefix && history.SequenceOffset > 0 {
			// Context can increment the sequence without rendering a turn.
			// Use the full projection when it is the only omitted prefix.
			return errProjectionUnavailable
		}
		if err := p.checkDisplayPage(ctx, id, lower, upper); err != nil {
			return err
		}
		var close, terminal int64
		err = p.db.QueryRowContext(ctx, `SELECT COALESCE(MAX(line_seq+1),0),
COALESCE(MAX(CASE WHEN ref_key='terminal' THEN line_seq+1 ELSE 0 END),0),
COALESCE((SELECT ref_key FROM session_history_query_refs WHERE session_id=$1 AND ref_kind='turn_mode'
ORDER BY line_seq DESC LIMIT 1), 'executing')
FROM session_history_query_refs WHERE session_id=$1 AND ref_kind='turn_cursor'`, id).Scan(&close, &terminal, &history.CurrentMode)
		if err != nil {
			return projectionDBError(id, err)
		}
		if terminal > 0 {
			close = min(close, terminal-1)
		}
		if close > 0 && close <= 1<<53-1 {
			history.ClosedLogSeq = uint64(close)
		}

		const refsTable = "session_history_query_refs"
		refs, err := p.displayRefs(ctx, id, `SELECT r.line_seq, r.byte_offset, r.byte_len, CASE WHEN r.ref_kind='run_end' THEN 'chat_run_end' ELSE r.ref_kind END, r.ref_key, r.run_id
FROM `+refsTable+` r WHERE r.session_id=$1 AND (
(r.ref_kind='turn_page_node' AND r.line_seq BETWEEN $2 AND $3)
OR (r.ref_kind IN ('turn_run_start','run_end') AND r.ref_key IN (
SELECT ref_key FROM session_history_query_refs WHERE session_id=$1 AND ref_kind='run'
AND response_group=0 AND line_seq BETWEEN $2 AND $3 AND ref_key=input_run_id))
OR (r.ref_kind='turn_annotation' AND EXISTS (
SELECT 1 FROM `+refsTable+` a WHERE a.session_id=r.session_id AND a.ref_key=r.ref_key
AND a.ref_kind=(CASE WHEN r.run_id='run_timing' THEN 'turn_tool_call' ELSE 'turn_page_node' END)
AND a.line_seq BETWEEN $2 AND $3))
OR (r.ref_kind='turn_wait_end' AND r.line_seq BETWEEN $2 AND $3 AND EXISTS (
SELECT 1 FROM `+refsTable+` m WHERE m.session_id=$1 AND m.ref_kind='turn_page_node' AND m.run_id='message'
AND m.line_seq<r.line_seq AND m.line_seq>(
SELECT MAX(s.line_seq) FROM `+refsTable+` s
WHERE s.session_id=$1 AND s.ref_kind='turn_run_start' AND s.ref_key=r.ref_key))))
ORDER BY r.line_seq`, id, lower, upper)
		if err != nil {
			return err
		}
		refs = append(refs, pageCompactions...)
		slices.SortFunc(refs, func(a, b displayRef) int { return a.line - b.line })
		for _, ref := range refs {
			entry, err := history.readRef(ctx, f, state, ref)
			if err != nil {
				return err
			}
			expectedKind := ref.data
			switch ref.kind {
			case "turn_run_start":
				expectedKind = "run_start"
			case "turn_wait_end", "chat_run_end":
				expectedKind = "run_end"
			case "compaction", "tool_result_archive", "run_start", "run_end":
				expectedKind = ref.kind
			}
			if entry.Kind != expectedKind {
				return ErrPathChanged
			}
			if ref.kind == "turn_run_start" || ref.kind == "chat_run_end" {
				history.RunControls = append(history.RunControls, entry)
				continue
			}
			if ref.kind == "turn_annotation" {
				history.Annotations = append(history.Annotations, entry)
				continue
			}
			history.Entries = append(history.Entries, entry)
		}
		// A page can omit the run or branch controls that decide whether a
		// question is still live. Locally closed questions need no full load.
		if hasUnresolvedDisplayWait(history.Entries) {
			return errProjectionUnavailable
		}
		return materializeExternalEntriesWithContext(ctx, open, history.Entries)
	})
	return history, found, err
}

func hasUnresolvedDisplayWait(entries []Entry) bool {
	answered, interrupted := map[string]bool{}, map[string]bool{}
	for i := len(entries) - 1; i >= 0; i-- {
		entry := entries[i]
		switch entry.Kind {
		case "ask_user_answer":
			var answer struct {
				ToolCallID string `json:"tool_call_id"`
			}
			_ = json.Unmarshal(entry.Extra["data"], &answer)
			answered[answer.ToolCallID] = true
		case "run_end":
			run := string(entry.Extra["run_id"])
			switch BusinessRunStatus(entry) {
			case "interrupted":
				interrupted[run] = true
			case "waiting_for_input":
				var pause struct {
					ToolCallID string `json:"tool_call_id"`
				}
				_ = json.Unmarshal(entry.Extra["pause_tool_data"], &pause)
				if pause.ToolCallID != "" && !answered[pause.ToolCallID] && !interrupted[run] {
					return true
				}
			}
		}
	}
	return false
}

func (p *HistoryProjection) checkDisplayPage(ctx context.Context, id string, lower, upper int) error {
	var unsafe bool
	err := p.db.QueryRowContext(ctx, `SELECT EXISTS (
SELECT 1 FROM session_history_query_refs WHERE session_id=$1 AND
(ref_kind='turn_tool_call' OR (ref_kind='turn_page_node' AND ref_key<>''))
GROUP BY ref_kind,ref_key HAVING COUNT(*)>1
) OR EXISTS (
SELECT 1 FROM session_history_query_refs c
JOIN session_history_query_refs u ON u.session_id=c.session_id AND u.ref_kind='turn_tool_use' AND u.ref_key=c.ref_key
WHERE c.session_id=$1 AND c.ref_kind='turn_tool_call'
AND (c.line_seq BETWEEN $2 AND $3) <> (u.line_seq BETWEEN $2 AND $3)
) OR EXISTS (
SELECT 1 FROM session_history_query_refs p WHERE p.session_id=$1 AND p.ref_kind='turn_pause_tool'
AND NOT EXISTS (SELECT 1 FROM session_history_query_refs c WHERE c.session_id=$1
AND c.ref_kind='turn_tool_call' AND c.ref_key=p.ref_key AND c.line_seq<p.line_seq)
)`, id, lower, upper).Scan(&unsafe)
	if err != nil {
		return projectionDBError(id, err)
	}
	if unsafe {
		return errProjectionUnavailable
	}
	return nil
}

// Idless compaction annotations are selected by their original branch
// parent. Only offsets and lifecycle phases are needed to find page bounds.
func (p *HistoryProjection) displayCompactionRefs(ctx context.Context, id string) ([]displayRef, error) {
	const activeParent = `(r.input_run_id='' OR EXISTS (
SELECT 1 FROM session_history_query_refs a WHERE a.session_id=r.session_id AND a.ref_kind='turn_active_id' AND a.ref_key=r.input_run_id))`
	refs, err := p.displayRefs(ctx, id, `SELECT r.line_seq, r.byte_offset, r.byte_len,
CASE r.response_group WHEN 1 THEN 'tool_result_archive' WHEN 2 THEN 'run_start' WHEN 3 THEN 'run_end' ELSE 'compaction' END,
r.ref_key, r.run_id
FROM session_history_query_refs r WHERE r.session_id=$1 AND r.ref_kind='turn_compaction'
AND (r.response_group=3 OR r.is_answer=0 OR `+activeParent+`)
ORDER BY r.line_seq`, id)
	if err != nil {
		return nil, err
	}
	starts := make(map[string]bool)
	for _, ref := range refs {
		if ref.kind == "run_start" {
			starts[ref.key] = true
		}
	}
	hasOrphanEnd := false
	for _, ref := range refs {
		if ref.kind == "run_end" && !starts[ref.key] {
			hasOrphanEnd = true
			break
		}
	}
	if !hasOrphanEnd {
		return refs, nil
	}
	// Legacy manual-compaction runs write a plain run_start (without
	// compaction_run:true) and a compaction_run:true run_end with no message
	// records in between. AnswerBranchEntries only admits such a run_end when
	// it is itself on the active branch or a root message exists between its
	// run_start and run_end; otherwise it is guaranteed excluded and can be
	// filtered out without falling back to a full journal load.
	const activeStartParent = `(s.input_run_id='' OR EXISTS (
SELECT 1 FROM session_history_query_refs a WHERE a.session_id=s.session_id AND a.ref_kind='turn_active_id' AND a.ref_key=s.input_run_id))`
	var admittedOrphan bool
	err = p.db.QueryRowContext(ctx, `SELECT EXISTS (
SELECT 1 FROM session_history_query_refs r
WHERE r.session_id=$1 AND r.ref_kind='turn_compaction' AND r.response_group=3
AND NOT EXISTS (
  SELECT 1 FROM session_history_query_refs s
  WHERE s.session_id=r.session_id AND s.ref_kind='turn_compaction' AND s.response_group=2
  AND s.ref_key=r.ref_key AND (s.is_answer=0 OR `+activeStartParent+`)
)
AND (r.is_answer=0 OR EXISTS (
  SELECT 1 FROM session_history_query_refs rs
  JOIN session_history_query_refs m
    ON m.session_id=r.session_id AND m.ref_kind='turn_page_node' AND m.run_id='message'
  WHERE rs.session_id=r.session_id AND rs.ref_kind='turn_run_start' AND rs.ref_key=r.ref_key
  AND m.line_seq>rs.line_seq AND m.line_seq<r.line_seq
)))`, id).Scan(&admittedOrphan)
	if err != nil {
		return nil, projectionDBError(id, err)
	}
	if admittedOrphan {
		return nil, errProjectionUnavailable
	}
	filtered := make([]displayRef, 0, len(refs))
	for _, ref := range refs {
		if ref.kind == "run_end" && !starts[ref.key] {
			continue
		}
		filtered = append(filtered, ref)
	}
	return filtered, nil
}

func (p *HistoryProjection) displayRefs(ctx context.Context, id, query string, args ...any) ([]displayRef, error) {
	rows, err := p.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, projectionDBError(id, err)
	}
	defer rows.Close()
	var refs []displayRef
	for rows.Next() {
		var ref displayRef
		if err := rows.Scan(&ref.line, &ref.offset, &ref.length, &ref.kind, &ref.key, &ref.data); err != nil {
			return nil, projectionDBError(id, err)
		}
		refs = append(refs, ref)
	}
	if err := rows.Err(); err != nil {
		return nil, projectionDBError(id, err)
	}
	return refs, nil
}

func (h *DisplayHistory) readRef(ctx context.Context, f *os.File, state historyProjectionState, ref displayRef) (Entry, error) {
	if ref.offset < 0 || ref.length <= 0 || ref.offset > state.version.size-int64(ref.length) ||
		ref.line < 0 {
		return Entry{}, ErrPathChanged
	}
	raw, err := readProjectionRecord(ctx, f, ref.messagePosition)
	if err != nil {
		return Entry{}, err
	}
	h.JournalBytes += int64(len(raw))
	if !utf8.Valid(raw) || raw[len(raw)-1] != '\n' {
		return Entry{}, ErrPathChanged
	}
	entry, ok, err := decodeProjectionEntry(raw, ref.messagePosition)
	if err != nil || !ok {
		return Entry{}, ErrPathChanged
	}
	return entry, nil
}
