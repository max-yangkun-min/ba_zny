// Package actiongate owns trusted input provenance.
package actiongate

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"sort"
)

const OriginSchema = `
CREATE TABLE action_origins(owner_id TEXT NOT NULL,id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(owner_id,id));
CREATE TABLE input_origin_bindings(owner_id TEXT NOT NULL,session_id TEXT NOT NULL,request_id TEXT NOT NULL,origin_ids TEXT NOT NULL,item_id TEXT NOT NULL DEFAULT '',PRIMARY KEY(owner_id,session_id,request_id));`

const Schema = OriginSchema

type Store struct {
	DB       *sql.DB
	Postgres bool
}

func (s *Store) b(n int) string {
	if s.Postgres {
		return fmt.Sprintf("$%d", n)
	}
	return "?"
}

type Origin struct {
	ID       string `json:"id"`
	Kind     string `json:"kind"`
	Material string `json:"material,omitempty"`
}

// Bind registers immutable trigger snapshots and their request binding atomically.
// Repeating it preserves the immutable trigger snapshot.
func (s *Store) Bind(ctx context.Context, owner, session, request string, ids []string, origins ...Origin) error {
	if owner == "" || session == "" || request == "" || len(ids) == 0 {
		return errors.New("input origin binding required")
	}
	ids = append([]string(nil), ids...)
	sort.Strings(ids)
	ids = slices.Compact(ids)
	provided := make(map[string]Origin, len(origins))
	for _, origin := range origins {
		if !slices.Contains(ids, origin.ID) || (origin.Kind != "owner" && origin.Kind != "external") {
			return errors.New("invalid trigger snapshot")
		}
		provided[origin.ID] = origin
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, id := range ids {
		if id == "" {
			return errors.New("input origin unavailable")
		}
		origin, supplied := provided[id]
		if supplied {
			raw, _ := json.Marshal(origin)
			if _, err := tx.ExecContext(ctx, "INSERT INTO action_origins(owner_id,id,payload) VALUES("+s.b(1)+","+s.b(2)+","+s.b(3)+") ON CONFLICT(owner_id,id) DO NOTHING", owner, id, string(raw)); err != nil {
				return err
			}
		}
		var raw string
		if err := tx.QueryRowContext(ctx, "SELECT payload FROM action_origins WHERE owner_id="+s.b(1)+" AND id="+s.b(2), owner, id).Scan(&raw); err != nil {
			return err
		}
		var stored Origin
		if err := json.Unmarshal([]byte(raw), &stored); err != nil {
			return err
		}
		if supplied && stored.Kind != origin.Kind {
			return errors.New("input origin kind is immutable")
		}
	}
	raw, _ := json.Marshal(ids)
	if _, err := tx.ExecContext(ctx, "INSERT INTO input_origin_bindings(owner_id,session_id,request_id,origin_ids) VALUES("+s.b(1)+","+s.b(2)+","+s.b(3)+","+s.b(4)+") ON CONFLICT(owner_id,session_id,request_id) DO NOTHING", owner, session, request, string(raw)); err != nil {
		return err
	}
	var old string
	if err := tx.QueryRowContext(ctx, "SELECT origin_ids FROM input_origin_bindings WHERE owner_id="+s.b(1)+" AND session_id="+s.b(2)+" AND request_id="+s.b(3), owner, session, request).Scan(&old); err != nil {
		return err
	}
	var saved []string
	if err := json.Unmarshal([]byte(old), &saved); err != nil {
		return err
	}
	if !slices.Equal(ids, saved) {
		return errors.New("input origin binding is immutable")
	}
	return tx.Commit()
}
