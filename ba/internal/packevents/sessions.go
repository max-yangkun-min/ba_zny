package packevents

import (
	"context"
	"database/sql"
	"errors"

	"github.com/blade-hq/blade-agent/ba/internal/packstate"
	"github.com/google/uuid"
)

func (s Store) readySessionByTag(ctx context.Context, q packstate.SQL, user, name, tag string) (string, error) {
	var sid string
	err := q.QueryRowContext(ctx, s.Bind(`SELECT r.session_id FROM pack_route r JOIN sessions s ON s.id=r.session_id AND s.user_id=r.user_id
  WHERE r.user_id=? AND r.pack=? AND r.tag=? AND r.ready=? ORDER BY r.session_id LIMIT 1`), user, name, tag, true).Scan(&sid)
	return sid, err
}

func (s Store) reserveRoute(ctx context.Context, q packstate.SQL, user, name, tag, title string) (string, error) {
	sid := stableID("pk-", user, name, tag)
	_, err := q.ExecContext(ctx, s.Bind(`INSERT INTO pack_route(user_id,pack,tag,session_id,title,ready)
  VALUES(?,?,?,?,?,?) ON CONFLICT(user_id,pack,tag,session_id) DO NOTHING`), user, name, tag, sid, title, false)
	return sid, err
}

// CreateSession shares the same tag reservation as event delivery. The existing
// session provisioner is idempotent for the reserved ID. Provision outside the
// database lock so a lost response leaves a retryable, non-visible route.
func (s Store) CreateSession(ctx context.Context, user, name, tag, title, requestID string, provision func(context.Context, string, string, string) error) (string, error) {
	if tag == "" {
		if requestID == "" {
			tag = "private:" + uuid.NewString()
		} else {
			tag = stableID("private:request-", user, name, requestID)
		}
	}
	var sid string
	var ready bool
	err := s.Write(ctx, user, name, func(q packstate.SQL) error {
		if _, err := s.enabled(ctx, q, user, name); err != nil {
			return err
		}
		existing, err := s.readySessionByTag(ctx, q, user, name, tag)
		if err == nil {
			sid, ready = existing, true
			return nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		routes, err := s.routes(ctx, q, user, name, tag)
		if err != nil {
			return err
		}
		if len(routes) > 0 {
			sid = routes[0]
			return q.QueryRowContext(ctx, s.Bind(`SELECT title FROM pack_route WHERE user_id=? AND pack=? AND tag=? AND session_id=?`), user, name, tag, sid).Scan(&title)
		}
		sid, err = s.reserveRoute(ctx, q, user, name, tag, title)
		return err
	})
	if err != nil || ready {
		return sid, err
	}
	if err = provision(ctx, user, sid, title); err != nil {
		return "", err
	}
	err = s.Write(ctx, user, name, func(q packstate.SQL) error {
		if _, err := s.enabled(ctx, q, user, name); err != nil {
			return err
		}
		row, err := q.ExecContext(ctx, s.Bind(`UPDATE pack_route SET ready=? WHERE user_id=? AND pack=? AND tag=? AND session_id=?
   AND EXISTS (SELECT 1 FROM sessions WHERE id=pack_route.session_id AND user_id=pack_route.user_id)`), true, user, name, tag, sid)
		if err != nil {
			return err
		}
		count, err := row.RowsAffected()
		if err == nil && count == 0 {
			return sql.ErrNoRows
		}
		return err
	})
	if err == nil && s.SessionReady != nil {
		s.SessionReady(ctx, user, sid, name)
	}
	return sid, err
}

type SessionProjection struct {
	Title  string
	Status string
	Tag    string
}

// OwnedSession requires a ready route and an existing session of the same account.
func (s Store) OwnedSession(ctx context.Context, user, name, sid string) (SessionProjection, error) {
	var session SessionProjection
	if _, err := s.enabled(ctx, s.DB, user, name); err != nil {
		return session, err
	}
	err := s.DB.QueryRowContext(ctx, s.Bind(`SELECT COALESCE(s.intent,''), COALESCE(s.status,''), r.tag FROM pack_route r
  JOIN sessions s ON s.id=r.session_id AND s.user_id=r.user_id
  WHERE r.user_id=? AND r.pack=? AND r.session_id=? AND r.ready=? ORDER BY r.tag LIMIT 1`), user, name, sid, true).Scan(&session.Title, &session.Status, &session.Tag)
	return session, err
}
