// Package actiongate owns trusted input provenance and owner approvals.
package actiongate

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"sort"
	"strings"
)

const OriginSchema = `
CREATE TABLE action_origins(owner_id TEXT NOT NULL,id TEXT NOT NULL,payload TEXT NOT NULL,private_read INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(owner_id,id));
CREATE TABLE input_origin_bindings(owner_id TEXT NOT NULL,session_id TEXT NOT NULL,request_id TEXT NOT NULL,origin_ids TEXT NOT NULL,item_id TEXT NOT NULL DEFAULT '',PRIMARY KEY(owner_id,session_id,request_id));`

type Store struct {
	DB        *sql.DB
	Postgres  bool
	CipherKey []byte
	tx        *sql.Tx
}

func (s *Store) b(n int) string {
	if s.Postgres {
		return fmt.Sprintf("$%d", n)
	}
	return "?"
}

type Place struct {
	Connector        string `json:"connector"`
	Connection       string `json:"connection"`
	App              string `json:"app,omitempty"`
	Conversation     string `json:"conversation"`
	Thread           string `json:"thread,omitempty"`
	Message          string `json:"message,omitempty"`
	Sender           string `json:"sender,omitempty"`
	ConversationType string `json:"conversation_type,omitempty"`
	ConversationName string `json:"conversation_name,omitempty"`
	SenderName       string `json:"sender_name,omitempty"`
}
type Origin struct {
	ID       string  `json:"id"`
	Kind     string  `json:"kind"`
	Material string  `json:"material,omitempty"`
	Places   []Place `json:"places,omitempty"`
}
type Source struct {
	IDs        []string `json:"ids"`
	Bound      bool     `json:"bound"`
	External   bool     `json:"external"`
	Unresolved bool     `json:"unresolved,omitempty"`
	Private    bool     `json:"private"`
	Materials  []string `json:"materials"`
	Places     []Place  `json:"places"`
}

func (s *Store) origin(ctx context.Context, owner, id string) (Origin, bool, error) {
	var raw string
	var private int
	var o Origin
	err := s.query().QueryRowContext(ctx, "SELECT payload,private_read FROM action_origins WHERE owner_id="+s.b(1)+" AND id="+s.b(2), owner, id).Scan(&raw, &private)
	if err != nil {
		return o, false, err
	}
	err = json.Unmarshal([]byte(raw), &o)
	return o, private != 0, err
}
func (s *Store) Register(ctx context.Context, owner string, o Origin) error {
	if owner == "" || o.ID == "" || (o.Kind != "owner" && o.Kind != "external") {
		return errors.New("invalid input origin")
	}
	raw, err := json.Marshal(o)
	if err != nil {
		return err
	}
	_, err = s.query().ExecContext(ctx, "INSERT INTO action_origins(owner_id,id,payload,private_read) VALUES("+s.b(1)+","+s.b(2)+","+s.b(3)+",0) ON CONFLICT(owner_id,id) DO NOTHING", owner, o.ID, string(raw))
	if err != nil {
		return err
	}
	stored, _, err := s.origin(ctx, owner, o.ID)
	if err != nil {
		return err
	}
	storedRaw, _ := json.Marshal(stored)
	if !bytes.Equal(storedRaw, raw) {
		return errors.New("input origin is immutable")
	}
	return nil
}

// Bind registers immutable trigger snapshots and their request binding atomically.
// Repeating it never clears the separately stored private-read flag.
func (s *Store) Bind(ctx context.Context, owner, session, request string, ids []string, origins ...Origin) error {
	if owner == "" || session == "" || request == "" || len(ids) == 0 {
		return errors.New("input origin binding required")
	}
	ids = append([]string(nil), ids...)
	sort.Strings(ids)
	ids = slices.Compact(ids)
	return s.locked(ctx, owner, func(scoped *Store) error {
		for _, o := range origins {
			if !slices.Contains(ids, o.ID) {
				return errors.New("unbound trigger snapshot")
			}
			if err := scoped.Register(ctx, owner, o); err != nil {
				return err
			}
		}
		source, err := scoped.resolveIDs(ctx, owner, ids)
		if err != nil {
			return err
		}
		if len(source.IDs) != len(ids) {
			return errors.New("input origin unavailable")
		}
		raw, _ := json.Marshal(ids)
		if _, err = scoped.query().ExecContext(ctx, "INSERT INTO input_origin_bindings(owner_id,session_id,request_id,origin_ids) VALUES("+s.b(1)+","+s.b(2)+","+s.b(3)+","+s.b(4)+") ON CONFLICT(owner_id,session_id,request_id) DO NOTHING", owner, session, request, string(raw)); err != nil {
			return err
		}
		var old string
		err = scoped.query().QueryRowContext(ctx, "SELECT origin_ids FROM input_origin_bindings WHERE owner_id="+s.b(1)+" AND session_id="+s.b(2)+" AND request_id="+s.b(3), owner, session, request).Scan(&old)
		if err == nil && old != string(raw) {
			return errors.New("input origin binding is immutable")
		}
		return err
	})
}
func (s *Store) Resolve(ctx context.Context, owner, session, request string) (Source, error) {
	var raw string
	err := s.query().QueryRowContext(ctx, "SELECT origin_ids FROM input_origin_bindings WHERE owner_id="+s.b(1)+" AND session_id="+s.b(2)+" AND request_id="+s.b(3), owner, session, request).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return Source{IDs: []string{}, Materials: []string{}, Places: []Place{}, External: true}, nil
	}
	if err != nil {
		return Source{}, err
	}
	var ids []string
	if err = json.Unmarshal([]byte(raw), &ids); err != nil {
		return Source{}, err
	}
	source, err := s.resolveIDs(ctx, owner, ids)
	source.Bound = true
	return source, err
}

// One query for all roots; there are no parent or historical edges to traverse.
func (s *Store) resolveIDs(ctx context.Context, owner string, ids []string) (Source, error) {
	out := Source{IDs: []string{}, Materials: []string{}, Places: []Place{}}
	if len(ids) == 0 {
		out.External, out.Unresolved = true, true
		return out, nil
	}
	args := []any{owner}
	bindings := make([]string, len(ids))
	for i, id := range ids {
		args = append(args, id)
		bindings[i] = s.b(i + 2)
	}
	rows, err := s.query().QueryContext(ctx, "SELECT id,payload,private_read FROM action_origins WHERE owner_id="+s.b(1)+" AND id IN ("+strings.Join(bindings, ",")+") ORDER BY id", args...)
	if err != nil {
		return out, err
	}
	defer rows.Close()
	for rows.Next() {
		var id, raw string
		var private int
		var o Origin
		if err := rows.Scan(&id, &raw, &private); err != nil {
			return out, err
		}
		if err := json.Unmarshal([]byte(raw), &o); err != nil {
			return out, err
		}
		out.IDs = append(out.IDs, id)
		out.External = out.External || o.Kind == "external"
		out.Unresolved = out.Unresolved || o.Kind == "external" && len(o.Places) == 0
		out.Private = out.Private || private != 0
		out.Places = append(out.Places, o.Places...)
		if o.Material != "" {
			out.Materials = append(out.Materials, o.Material)
		}
	}
	if len(out.IDs) != len(ids) {
		out.External, out.Unresolved = true, true
	}
	return out, rows.Err()
}
func (s *Store) MarkPrivate(ctx context.Context, owner, session, request string, execution ...string) error {
	return s.locked(ctx, owner, func(scoped *Store) error {
		if len(execution) > 0 && execution[0] != "" {
			source, err := scoped.ResolveInvocation(ctx, owner, session, request, execution[0])
			if err != nil {
				return err
			}
			return scoped.markPrivateIDs(ctx, owner, source.IDs)
		}
		return scoped.markPrivate(ctx, owner, session, request)
	})
}
func (s *Store) markPrivate(ctx context.Context, owner, session, request string) error {
	source, err := s.Resolve(ctx, owner, session, request)
	if err != nil {
		return err
	}

	return s.markPrivateIDs(ctx, owner, source.IDs)
}
func (s *Store) markPrivateIDs(ctx context.Context, owner string, ids []string) error {
	for _, id := range ids {
		if _, err := s.query().ExecContext(ctx, "UPDATE action_origins SET private_read=1 WHERE owner_id="+s.b(1)+" AND id="+s.b(2)+" AND private_read=0", owner, id); err != nil {
			return err
		}
	}
	return nil
}

type queryer interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

func (s *Store) query() queryer {
	if s.tx != nil {
		return s.tx
	}
	return s.DB
}
func (s *Store) locked(ctx context.Context, owner string, use func(*Store) error) error {
	if s.tx != nil {
		return use(s)
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	// An actual row lock, not a process-local mutex. No provider IO is done here.
	if _, err = tx.ExecContext(ctx, "INSERT INTO action_owner_locks(owner_id) VALUES("+s.b(1)+") ON CONFLICT(owner_id) DO UPDATE SET owner_id=excluded.owner_id", owner); err != nil {
		return err
	}
	scoped := *s
	scoped.tx = tx
	if err = use(&scoped); err != nil {
		return err
	}
	return tx.Commit()
}
