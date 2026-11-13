package actiongate

import (
	"context"
	"database/sql"
	"errors"
	"time"
)

type Decision struct {
	Revision int    `json:"expected_revision"`
	Digest   string `json:"payload_digest"`
	Request  string `json:"decision_request_id"`
	Approve  bool   `json:"approve"`
}

func (s *Store) update(ctx context.Context, a *Approval, state, kind string, now time.Time) error {
	a.Revision++
	a.State = state
	a.UpdatedAt = now.UnixMilli()
	_, err := s.query().ExecContext(ctx, "UPDATE connector_approvals SET revision="+s.b(1)+",state="+s.b(2)+",updated_at="+s.b(3)+",actor_id="+s.b(4)+",dispatch_id="+s.b(5)+",remote_started="+s.b(6)+",error="+s.b(7)+" WHERE owner_id="+s.b(8)+" AND id="+s.b(9), a.Revision, a.State, a.UpdatedAt, a.Actor, a.DispatchID, boolInt(a.RemoteStarted), a.Error, a.Owner, a.ID)
	if err != nil {
		return err
	}
	return s.event(ctx, *a, kind)
}
func boolInt(b bool) int {
	if b {
		return 1
	}
	return 0
}
func (s *Store) Decide(ctx context.Context, owner, actor, id string, d Decision, now time.Time) (Approval, error) {
	var a Approval
	if owner == "" || actor != owner || d.Request == "" {
		return a, errors.New("只有所有者本人可以决定")
	}
	err := s.locked(ctx, owner, func(scoped *Store) error {
		var e error
		a, e = scoped.Get(ctx, owner, id)
		if e != nil {
			return e
		}
		var prior string
		if e = scoped.query().QueryRowContext(ctx, "SELECT decision_request_id FROM connector_approvals WHERE owner_id="+s.b(1)+" AND id="+s.b(2), owner, id).Scan(&prior); e != nil {
			return e
		}
		expectedState := "rejected"
		if d.Approve {
			expectedState = "approved"
		}
		if prior == d.Request && a.Digest == d.Digest && a.Actor == actor {
			if a.State == expectedState || (d.Approve && a.State != "rejected" && a.State != "pending") {
				return nil
			}
			return errors.New("此确认已作出另一项决定")
		}
		if a.State != "pending" || a.Revision != d.Revision || a.Digest != d.Digest {
			return errors.New("确认内容或状态已变化，请刷新卡片")
		}
		if a.ExpiresAt <= now.UnixMilli() {
			return scoped.update(ctx, &a, "expired", "approval_result", now)
		}
		a.Actor = actor
		if _, e = scoped.query().ExecContext(ctx, "UPDATE connector_approvals SET decision_request_id="+s.b(1)+" WHERE owner_id="+s.b(2)+" AND id="+s.b(3), d.Request, owner, id); e != nil {
			return e
		}
		return scoped.update(ctx, &a, expectedState, "approval_decided", now)
	})
	return a, err
}
func (s *Store) Claim(ctx context.Context, owner, id, adapter string, now time.Time) (*Approval, error) {
	var claimed *Approval
	err := s.locked(ctx, owner, func(scoped *Store) error {
		a, e := scoped.Get(ctx, owner, id)
		if e != nil {
			return e
		}
		if a.State != "approved" || a.Call.Adapter != adapter {
			return nil
		}
		if a.ExpiresAt <= now.UnixMilli() {
			return scoped.update(ctx, &a, "expired", "approval_result", now)
		}
		a.DispatchID = "dispatch-" + nonce()
		if e = scoped.update(ctx, &a, "executing", "approval_decided", now); e != nil {
			return e
		}
		claimed = &a
		return nil
	})
	return claimed, err
}
func (s *Store) StartRemote(ctx context.Context, a Approval) error {
	result, err := s.DB.ExecContext(ctx, "UPDATE connector_approvals SET remote_started=1 WHERE owner_id="+s.b(1)+" AND id="+s.b(2)+" AND state='executing' AND dispatch_id="+s.b(3)+" AND remote_started=0", a.Owner, a.ID, a.DispatchID)
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err == nil && n != 1 {
		return errors.New("此动作已发送或不再可执行")
	}
	return err
}
func (s *Store) Finish(ctx context.Context, claimed Approval, state string, result []byte, message string) error {
	if state != "succeeded" && state != "failed" && state != "uncertain" && state != "cancelled" {
		return errors.New("invalid action result")
	}
	return s.locked(ctx, claimed.Owner, func(scoped *Store) error {
		a, e := scoped.Get(ctx, claimed.Owner, claimed.ID)
		if e != nil {
			return e
		}
		if a.State != "executing" || a.DispatchID != claimed.DispatchID {
			return errors.New("dispatch no longer active")
		}
		if len(result) > 0 {
			encrypted, e := scoped.seal(a.ID, a.Digest+":result", result)
			if e != nil {
				return e
			}
			if _, e = scoped.query().ExecContext(ctx, "UPDATE connector_approvals SET result="+s.b(1)+" WHERE owner_id="+s.b(2)+" AND id="+s.b(3), encrypted, a.Owner, a.ID); e != nil {
				return e
			}
		}
		a.Error = message
		return scoped.update(ctx, &a, state, "approval_result", time.Now())
	})
}

// List returns authoritative snapshots for all hosts. Polling and history use
// these same revisioned rows; decoded provider metadata cannot create a card.
func (s *Store) List(ctx context.Context, owner, session string) ([]Approval, error) {
	// Keep active work independent of the bounded history window. Both branches
	// use the same owner/session scope and the existing state/history indexes.
	args := []any{}
	scope := func() string {
		args = append(args, owner)
		where := "owner_id=" + s.b(len(args))
		if session != "" {
			args = append(args, session)
			where += " AND session_id=" + s.b(len(args))
		}
		return where
	}
	active, history := scope(), scope()
	query := "SELECT id FROM (SELECT id,created_at FROM connector_approvals WHERE " + active + " AND state IN ('pending','approved','executing') UNION SELECT id,created_at FROM (SELECT id,created_at FROM connector_approvals WHERE " + history + " ORDER BY created_at DESC,id LIMIT 200) recent) visible ORDER BY created_at DESC,id"
	rows, e := s.query().QueryContext(ctx, query, args...)
	if e != nil {
		return nil, e
	}
	ids := []string{}
	for rows.Next() {
		var id string
		if e = rows.Scan(&id); e != nil {
			rows.Close()
			return nil, e
		}
		ids = append(ids, id)
	}
	e = rows.Err()
	rows.Close()
	if e != nil {
		return nil, e
	}
	out := []Approval{}
	for _, id := range ids {
		a, e := s.Get(ctx, owner, id)
		if e != nil {
			return nil, e
		}
		out = append(out, a)
	}
	return out, nil
}

// Work is bounded per tick, with no network/IO in a database transaction.
func (s *Store) Work(ctx context.Context, adapter string) ([]Approval, error) {
	rows, e := s.DB.QueryContext(ctx, "SELECT owner_id,id FROM connector_approvals WHERE adapter="+s.b(1)+" AND (state='approved' OR (state='pending' AND expires_at<="+s.b(2)+") OR (state='executing' AND updated_at<="+s.b(3)+")) ORDER BY updated_at LIMIT 100", adapter, time.Now().UnixMilli(), time.Now().Add(-10*time.Minute).UnixMilli())
	if e != nil {
		return nil, e
	}
	type key struct{ owner, id string }
	keys := []key{}
	for rows.Next() {
		var k key
		if e = rows.Scan(&k.owner, &k.id); e != nil {
			rows.Close()
			return nil, e
		}
		keys = append(keys, k)
	}
	e = rows.Err()
	rows.Close()
	if e != nil {
		return nil, e
	}
	out := []Approval{}
	for _, k := range keys {
		a, e := s.Get(ctx, k.owner, k.id)
		if errors.Is(e, sql.ErrNoRows) {
			continue
		}
		if e != nil {
			return nil, e
		}
		out = append(out, a)
	}
	return out, nil
}

// CancelExecution never cancels unrelated work in the same long-lived session.
func (s *Store) CancelExecution(ctx context.Context, owner, session, execution string) error {
	if execution == "" {
		return nil
	}
	return s.locked(ctx, owner, func(scoped *Store) error {
		actions, e := scoped.List(ctx, owner, session)
		if e != nil {
			return e
		}
		for _, a := range actions {
			if a.Call.Execution == execution && (a.State == "pending" || a.State == "approved") {
				if e = scoped.update(ctx, &a, "cancelled", "approval_result", time.Now()); e != nil {
					return e
				}
			}
		}
		return nil
	})
}
