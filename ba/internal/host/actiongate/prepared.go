package actiongate

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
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
	_, err := writer.ExecContext(ctx, "UPDATE input_origin_bindings SET item_id="+s.b(1)+" WHERE owner_id="+s.b(2)+" AND session_id="+s.b(3)+" AND request_id="+s.b(4)+" AND (item_id='' OR item_id="+s.b(5)+")", item, owner, session, request, item)
	return err
}

// executionIDs joins immutable accepted inputs, including co-consumed batch
// followers and later supplements. Missing bindings get external sentinel roots.
func (s *Store) executionIDs(ctx context.Context, owner, session, execution, request string) ([]string, bool, error) {
	rows, err := s.query().QueryContext(ctx, "SELECT q.id,COALESCE(q.client_request_id,''),COALESCE(b.origin_ids,'') FROM queued_chat_messages q LEFT JOIN prepared_chat_requests p ON p.item_id=q.id AND p.session_id=q.session_id LEFT JOIN input_origin_bindings b ON b.owner_id="+s.b(1)+" AND b.session_id=p.session_id AND b.request_id=p.client_request_id AND b.item_id=q.id WHERE (q.session_id="+s.b(2)+" AND q.execution_id="+s.b(3)+") OR (q.session_id="+s.b(4)+" AND q.target_run_id="+s.b(5)+")", owner, session, execution, session, execution)
	if err != nil {
		return nil, false, err
	}
	defer rows.Close()
	ids := []string{}
	bound := false
	for rows.Next() {
		var item, input, raw string
		if err := rows.Scan(&item, &input, &raw); err != nil {
			return nil, false, err
		}
		if raw == "" {
			ids = append(ids, "unknown-input-"+Digest([]string{owner, session, item}))
		} else {
			var roots []string
			if err := json.Unmarshal([]byte(raw), &roots); err != nil {
				return nil, false, err
			}
			ids = append(ids, roots...)
			if input == request {
				bound = true
			}
		}
	}
	sort.Strings(ids)
	return slices.Compact(ids), bound, rows.Err()
}

// ResolveInvocation proves consumption of a prepared item. A visible or
// caller-selected request ID is never an owner credential.
func (s *Store) ResolveInvocation(ctx context.Context, owner, session, request, execution string) (Source, error) {
	ids, bound, err := s.executionIDs(ctx, owner, session, execution, request)
	if err != nil {
		return Source{}, err
	}
	source, err := s.resolveIDs(ctx, owner, ids)
	source.Bound = bound && request != "" && execution != ""
	if !source.Bound {
		source.External = true
	}
	return source, err
}

// ExecutionOrigins lets the authenticated PA inherit the complete flat root set
// when it delegates a co-consumed execution. Unknown inputs remain external.
func (s *Store) ExecutionOrigins(ctx context.Context, owner, session, execution string) ([]Origin, error) {
	ids, _, err := s.executionIDs(ctx, owner, session, execution, "")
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
	rows, err := s.query().QueryContext(ctx, "SELECT payload FROM action_origins WHERE owner_id="+s.b(1)+" AND id IN ("+strings.Join(binds, ",")+")", args...)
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
