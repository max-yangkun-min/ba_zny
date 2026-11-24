package sessions

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"os"
	"path/filepath"
	"time"
)

type HistoryProjection struct {
	db *sql.DB
}

func NewHistoryProjection(db *sql.DB) *HistoryProjection {
	if db == nil {
		return nil
	}
	return &HistoryProjection{db: db}
}

var errProjectionUnavailable = errors.New("history projection unavailable")

func (p *HistoryProjection) withSnapshot(ctx context.Context, workspace, id string, request *string, readRefs bool, read func(*os.File, historyOpenFunc, historyProjectionState) error) error {
	if p == nil {
		return errProjectionUnavailable
	}
	if err := validateHistorySessionID(id); err != nil {
		return err
	}
	for attempt := 0; attempt < 3; attempt++ {
		err := withMessageJournal(ctx, workspace, id, func(f *os.File, open historyOpenFunc, version messageVersion) error {
			state, err := loadProjectionSnapshot(ctx, p.db, id, request)
			if err != nil && !errors.Is(err, sql.ErrNoRows) {
				return projectionDBError(id, err)
			}
			if !state.reusable(version) && !(state.version == version && state.parseVersion == historyProjectionParseVersion) {
				key := messageFlightKey{path: filepath.Join(workspace, id), version: version, projection: p.db}
				_, err := joinMessageFlight(ctx, key, func(shared context.Context, flight *messageFlight) {
					flight.err = p.catchUp(shared, workspace, id, version)
				})
				if err != nil {
					return err
				}
				state, err = loadProjectionSnapshot(ctx, p.db, id, request)
				if err != nil {
					return projectionDBError(id, err)
				}
				if state.version != version {
					return ErrPathChanged
				}
			}
			readErr := read(f, open, state)
			if errors.Is(readErr, errProjectionUnavailable) {
				return readErr
			}
			if readRefs {
				var revision int64
				err := p.db.QueryRowContext(ctx, "SELECT state_revision FROM session_history_projection WHERE session_id=$1", id).Scan(&revision)
				if errors.Is(err, sql.ErrNoRows) || err == nil && revision != state.stateRevision {
					return ErrPathChanged
				}
				if err != nil {
					return projectionDBError(id, err)
				}
			}
			if err := checkHistorySnapshot(ctx, workspace, id, version); err != nil {
				return err
			}
			return readErr
		})
		if !errors.Is(err, ErrPathChanged) {
			return err
		}
	}
	return ErrPathChanged
}

func projectionDBError(id string, err error) error {
	log.Printf("history projection session %s: %v", id, err)
	return errProjectionUnavailable
}

func checkHistorySnapshot(ctx context.Context, workspace, id string, version messageVersion) error {
	stable := false
	err := withMessageJournal(ctx, workspace, id, func(_ *os.File, _ historyOpenFunc, current messageVersion) error {
		stable = current == version
		return nil
	})
	if err == nil && !stable {
		return ErrPathChanged
	}
	return err
}

func (p *HistoryProjection) catchUp(ctx context.Context, workspace, id string, version messageVersion) error {
	prior, err := loadProjectionState(ctx, p.db, id)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return projectionDBError(id, err)
	}
	if prior.version == version && prior.parseVersion == historyProjectionParseVersion {
		return nil
	}
	return withMessageJournal(ctx, workspace, id, func(f *os.File, _ historyOpenFunc, current messageVersion) error {
		if current != version {
			return ErrPathChanged
		}
		var prefix *historyPrefix
		if prior.strictError == "" && prior.messageError == "" && prior.partialTail == 0 {
			prefix, err = prior.appendPrefix(ctx, f, current)
			if err != nil {
				return err
			}
		}
		update, err := scanHistoryProjection(ctx, f, id, current, prior, prefix)
		if errors.Is(err, errProjectionRebuild) {
			update, err = scanHistoryProjection(ctx, f, id, current, prior, nil)
		}
		if err != nil {
			return err
		}
		if err := checkHistorySnapshot(ctx, workspace, id, current); err != nil {
			return err
		}
		update.state.updatedAt = time.Now().UTC().Format(time.RFC3339Nano)
		err = writeHistoryProjection(ctx, p.db, id, prior, update)
		if err != nil && !errors.Is(err, ErrPathChanged) {
			return projectionDBError(id, err)
		}
		return err
	})
}

func (p *HistoryProjection) RequestEvidence(ctx context.Context, workspace, id, request string) (RequestEvidence, error) {
	missing := RequestEvidence{RequestID: request, Status: "not_found"}
	out := missing
	found := false
	var strict string
	err := p.withSnapshot(ctx, workspace, id, &request, false, func(_ *os.File, _ historyOpenFunc, state historyProjectionState) error {
		found, out, strict = true, missing, state.strictError
		if state.partialTail != 0 {
			strict = "request history is incomplete"
		}
		if strict != "" {
			return nil
		}
		if state.evidenceJSON.Valid {
			if err := json.Unmarshal([]byte(state.evidenceJSON.String), &out); err != nil {
				return projectionDBError(id, err)
			}
		}
		return nil
	})
	if errors.Is(err, errProjectionUnavailable) {
		return ReadRequestEvidenceContextAt(ctx, workspace, id, request)
	}
	if err == nil && strict != "" {
		err = errors.New(strict)
	}
	if err == nil && !found {
		err = os.ErrNotExist
	}
	if err != nil {
		return missing, err
	}
	return out, nil
}

func (p *HistoryProjection) ActivePlan(ctx context.Context, workspace, id string) (tip string, plan *Entry, err error) {
	err = p.withSnapshot(ctx, workspace, id, nil, false, func(f *os.File, _ historyOpenFunc, state historyProjectionState) error {
		tip, plan = state.tip, nil
		if state.messageError != "" {
			return errProjectionUnavailable
		}
		if state.plan.length == 0 {
			return nil
		}
		raw := []byte(state.planJSON.String)
		if !state.planJSON.Valid {
			var err error
			raw, err = readProjectionRecord(ctx, f, state.plan)
			if err != nil {
				return err
			}
		}
		entry, ok, err := decodeMessageEntry(raw, state.plan)
		if err != nil {
			return err
		}
		if !ok || entry.ID != state.planID || entry.Kind != "plan_update" {
			return ErrPathChanged
		}
		plan = &entry
		return nil
	})
	if errors.Is(err, errProjectionUnavailable) {
		return ReadSessionActivePlanAt(ctx, workspace, id)
	}
	if err != nil {
		return "", nil, err
	}
	return tip, plan, nil
}

func (p *HistoryProjection) ReadMessages(ctx context.Context, workspace, id string, q MessageHistoryQuery, owner bool, encode func(Entry, bool) ([]byte, error)) (out [][]byte, err error) {
	if q == (MessageHistoryQuery{}) {
		return ReadMessageHistory(ctx, workspace, id, q, owner, encode)
	}
	err = p.withSnapshot(ctx, workspace, id, nil, true, func(f *os.File, open historyOpenFunc, state historyProjectionState) error {
		if state.partialTail != 0 {
			return errProjectionUnavailable
		}
		if state.messageError != "" {
			return errors.New(state.messageError)
		}
		index, err := p.readMessageRefs(ctx, id, q)
		if err != nil {
			return projectionDBError(id, err)
		}
		out, err = index.readSelected(ctx, f, open, index.nodes, index.annotations, index.recoveries, encode)
		return err
	})
	if errors.Is(err, errProjectionUnavailable) {
		return ReadMessageHistory(ctx, workspace, id, q, owner, encode)
	}
	return out, err
}

func (p *HistoryProjection) readMessageRefs(ctx context.Context, id string, q MessageHistoryQuery) (*messageIndex, error) {
	kind, key := "run", q.RunID
	if q.Inputs {
		kind, key = "input", ""
	}
	if q.ToolCallID != "" {
		kind, key = "tool", q.ToolCallID
	}
	const columns = "line_seq,byte_offset,byte_len,response_group,response_order"
	const base = " FROM session_history_query_refs"
	const order = " ORDER BY response_group,response_order,line_seq"
	query := "SELECT " + columns + base + " WHERE session_id=$1 AND ref_kind=$2 AND ref_key=$3"
	args := []any{id, kind, key}
	if kind == "tool" {
		query += ` AND ($4='' OR run_id=$4 OR input_run_id=$4)
UNION SELECT ` + columns + base + ` WHERE session_id=$1 AND ref_kind='run' AND is_answer=1 AND ref_key=run_id
AND ($4='' OR run_id=$4 OR input_run_id=$4) AND ref_key IN (
SELECT input_run_id` + base + ` WHERE session_id=$1 AND ref_kind=$2 AND ref_key=$3
AND links_answers=1 AND input_run_id<>'' AND ($4='' OR run_id=$4 OR input_run_id=$4))`
		args = append(args, q.RunID)
	} else if kind == "input" && q.RunID != "" {
		query += " AND (response_group=1 OR run_id=$4 OR input_run_id=$4)"
		args = append(args, q.RunID)
	}
	rows, err := p.db.QueryContext(ctx, query+order, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	index := &messageIndex{}
	for rows.Next() {
		var pos messagePosition
		var group, order int
		if err := rows.Scan(&pos.line, &pos.offset, &pos.length, &group, &order); err != nil {
			return nil, err
		}
		i := len(index.records)
		index.records = append(index.records, messageRecord{messagePosition: pos})
		switch group {
		case 0:
			index.nodes = append(index.nodes, i)
		case 1:
			index.recoveries = append(index.recoveries, i)
		case 2:
			index.annotations = append(index.annotations, i)
		}
	}
	return index, rows.Err()
}
