package actiongate

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"slices"
	"sort"
	"strings"
)

type PreparedWriter interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
}

// ConfirmPrepared runs in the queue transaction, only for an authenticated
// backend producer after the immutable prepared payload was accepted/matched.
func (s *Store) ConfirmPrepared(ctx context.Context, writer PreparedWriter, owner, session, request, item string) error {
	query := fmt.Sprintf(`
		UPDATE input_origin_bindings SET item_id=%s
		WHERE owner_id=%s AND session_id=%s AND request_id=%s
		  AND (item_id='' OR item_id=%s)`, s.b(1), s.b(2), s.b(3), s.b(4), s.b(5))
	_, err := writer.ExecContext(ctx, query, item, owner, session, request, item)
	return err
}

// executionIDs joins immutable accepted inputs, including co-consumed batch
// followers and later supplements. Missing bindings get external sentinel roots.
func (s *Store) executionIDs(ctx context.Context, owner, session, execution string) ([]string, error) {
	query := fmt.Sprintf(`
		SELECT q.id, COALESCE(b.origin_ids,'')
		FROM queued_chat_messages q
		LEFT JOIN prepared_chat_requests p ON p.item_id=q.id AND p.session_id=q.session_id
		LEFT JOIN input_origin_bindings b
		  ON b.owner_id=%s AND b.session_id=p.session_id
		  AND b.request_id=p.client_request_id AND b.item_id=q.id
		WHERE (q.session_id=%s AND q.execution_id=%s)
		   OR (q.session_id=%s AND q.target_run_id=%s)`,
		s.b(1), s.b(2), s.b(3), s.b(4), s.b(5))
	rows, err := s.DB.QueryContext(ctx, query, owner, session, execution, session, execution)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	ids := []string{}
	for rows.Next() {
		var item, raw string
		if err := rows.Scan(&item, &raw); err != nil {
			return nil, err
		}
		if raw == "" {
			ids = append(ids, "unknown-input-"+Digest([]string{owner, session, item}))
		} else {
			var roots []string
			if err := json.Unmarshal([]byte(raw), &roots); err != nil {
				return nil, err
			}
			ids = append(ids, roots...)
		}
	}
	sort.Strings(ids)
	return slices.Compact(ids), rows.Err()
}

// ExecutionOrigins lets the authenticated PA inherit the complete flat root set
// when it delegates a co-consumed execution. Unknown inputs remain external.
func (s *Store) ExecutionOrigins(ctx context.Context, owner, session, execution string) ([]Origin, error) {
	ids, err := s.executionIDs(ctx, owner, session, execution)
	if err != nil {
		return nil, err
	}
	if len(ids) == 0 {
		ids = []string{"unknown-execution-" + Digest([]string{owner, session, execution})}
	}
	// A bounded IN query, never a provenance graph walk.
	args := []any{owner}
	binds := make([]string, len(ids))
	for i, id := range ids {
		args = append(args, id)
		binds[i] = s.b(i + 2)
	}
	rows, err := s.DB.QueryContext(ctx, "SELECT payload FROM action_origins WHERE owner_id="+s.b(1)+" AND id IN ("+strings.Join(binds, ",")+")", args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	known := map[string]Origin{}
	for rows.Next() {
		var raw string
		var o Origin
		if err := rows.Scan(&raw); err != nil {
			return nil, err
		}
		if err := json.Unmarshal([]byte(raw), &o); err != nil {
			return nil, err
		}
		known[o.ID] = o
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := make([]Origin, 0, len(ids))
	for _, id := range ids {
		o, ok := known[id]
		if !ok {
			o = Origin{ID: id, Kind: "external"}
		}
		out = append(out, o)
	}
	return out, nil
}

// Native Web input arrives under a verified interactive owner credential. An
// existing backend origin binding still wins (it may represent external work).
func (s *Store) ConfirmOwnerPrepared(ctx context.Context, w PreparedWriter, owner, session, request, item string) error {
	id := "owner-input-" + Digest([]string{owner, session, request})
	payload, _ := json.Marshal(Origin{ID: id, Kind: "owner"})
	if _, e := w.ExecContext(ctx, "INSERT INTO action_origins(owner_id,id,payload) VALUES("+s.b(1)+","+s.b(2)+","+s.b(3)+") ON CONFLICT(owner_id,id) DO NOTHING", owner, id, string(payload)); e != nil {
		return e
	}
	ids, _ := json.Marshal([]string{id})
	if _, e := w.ExecContext(ctx, "INSERT INTO input_origin_bindings(owner_id,session_id,request_id,origin_ids) VALUES("+s.b(1)+","+s.b(2)+","+s.b(3)+","+s.b(4)+") ON CONFLICT(owner_id,session_id,request_id) DO NOTHING", owner, session, request, string(ids)); e != nil {
		return e
	}
	return s.ConfirmPrepared(ctx, w, owner, session, request, item)
}

func Digest(value any) string {
	raw, _ := json.Marshal(value)
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}
