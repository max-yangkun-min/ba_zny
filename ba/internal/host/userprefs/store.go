// Package userprefs reads and writes the per-user preference and environment
// bucket tables that the Python server also uses. Schema ownership stays with
// Alembic: this package only reads and writes the existing columns and never
// runs a migration.
//
// Table names follow the database, not the route names: preferences live in
// user_preferences, while environment buckets live in user_env_bucket —
// singular, even though the route is /api/user/env-buckets.
package userprefs

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

// Store owns no state beyond its database handle. PostgreSQL rewrites the "?"
// placeholders to $N, matching the convention in the users store.
type Store struct {
	DB         *sql.DB
	PostgreSQL bool
}

func NewStore(database *sql.DB, postgres bool) *Store {
	return &Store{DB: database, PostgreSQL: postgres}
}

// Bucket is one named environment bucket: "global" applies to every tool call,
// while a skill id applies only while that skill runs.
type Bucket struct {
	Name string
	Env  map[string]string
}

func (s *Store) query(q string) string {
	if !s.PostgreSQL {
		return q
	}
	n := 0
	var out strings.Builder
	for _, r := range q {
		if r == '?' {
			n++
			fmt.Fprintf(&out, "$%d", n)
		} else {
			out.WriteRune(r)
		}
	}
	return out.String()
}

type execer interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

// CURRENT_TIMESTAMP is the one spelling accepted by both SQLite and
// PostgreSQL, and matches what SQLAlchemy's func.now() compiles to on each.
const preferenceUpsert = `INSERT INTO user_preferences(user_id,"key",value,updated_at)
VALUES(?,?,?,CURRENT_TIMESTAMP)
ON CONFLICT(user_id,"key") DO UPDATE SET value=excluded.value,updated_at=CURRENT_TIMESTAMP`

// Preference reports the stored value. The missing case is distinct from an
// empty stored value: the route renders it as JSON null rather than "".
func (s *Store) Preference(ctx context.Context, userID, key string) (string, bool, error) {
	var value sql.NullString
	err := s.DB.QueryRowContext(ctx,
		s.query(`SELECT value FROM user_preferences WHERE user_id=? AND "key"=?`),
		userID, key,
	).Scan(&value)
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	if !value.Valid {
		return "", false, nil
	}
	return value.String, true, nil
}

// Preferences reads several keys in one query. Keys that were never written,
// or whose stored value is NULL, are absent from the result, matching the
// missing case of Preference.
func (s *Store) Preferences(ctx context.Context, userID string, keys []string) (map[string]string, error) {
	values := make(map[string]string, len(keys))
	if len(keys) == 0 {
		return values, nil
	}
	args := make([]any, 0, len(keys)+1)
	args = append(args, userID)
	for _, key := range keys {
		args = append(args, key)
	}
	placeholders := strings.TrimSuffix(strings.Repeat("?,", len(keys)), ",")
	rows, err := s.DB.QueryContext(ctx,
		s.query(`SELECT "key", value FROM user_preferences WHERE user_id=? AND "key" IN (`+placeholders+`)`),
		args...,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var key string
		var value sql.NullString
		if err := rows.Scan(&key, &value); err != nil {
			return nil, err
		}
		if value.Valid {
			values[key] = value.String
		}
	}
	return values, rows.Err()
}

func (s *Store) SetPreference(ctx context.Context, userID, key, value string) error {
	_, err := s.DB.ExecContext(ctx, s.query(preferenceUpsert), userID, key, value)
	return err
}

// SetPreferenceWithToolSync writes the preference and rewrites every one of the
// user's sessions in a single transaction.
//
// Python serializes these two steps with two in-process locks
// (routes/user_preferences.py's _preference_update_lock and the session index's
// own lock). Those locks cannot serialize anything once the write happens in a
// different process, so the transaction — not a Go-side mutex — is what keeps
// the preference and the session rows from disagreeing. This is the one place
// in this migration where copying the original implementation would be wrong.
//
// The preference upsert deliberately runs first. It takes SQLite's write lock
// up front, so the later read-then-update cannot deadlock trying to upgrade a
// deferred transaction that started with a read.
func (s *Store) SetPreferenceWithToolSync(
	ctx context.Context, userID, key, value, toolName string, disabled bool,
) error {
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx, s.query(preferenceUpsert), userID, key, value); err != nil {
		return err
	}
	if err := s.syncDisabledTool(ctx, tx, userID, toolName, disabled); err != nil {
		return err
	}
	return tx.Commit()
}

// syncDisabledTool applies a user-level tool preference to all of the user's
// sessions, mirroring the Python session index: drop every existing occurrence,
// append once when disabled, and skip the row when nothing changed.
func (s *Store) syncDisabledTool(
	ctx context.Context, q execer, userID, toolName string, disabled bool,
) error {
	rows, err := q.QueryContext(ctx,
		s.query(`SELECT id,disable_tools_json FROM sessions WHERE user_id=?`), userID)
	if err != nil {
		return err
	}
	type pending struct {
		id    string
		tools []string
	}
	var updates []pending
	for rows.Next() {
		var id string
		var raw sql.NullString
		if err := rows.Scan(&id, &raw); err != nil {
			rows.Close()
			return err
		}
		tools := decodeStringList(raw.String)
		next := make([]string, 0, len(tools)+1)
		for _, item := range tools {
			if item != toolName {
				next = append(next, item)
			}
		}
		if disabled {
			next = append(next, toolName)
		}
		if sameList(next, tools) {
			continue
		}
		updates = append(updates, pending{id: id, tools: next})
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	if err := rows.Close(); err != nil {
		return err
	}
	for _, update := range updates {
		// Python writes json.dumps(..., ensure_ascii=False); Go's encoder keeps
		// non-ASCII literal too, and escapes no HTML here because the value is
		// a plain list of tool names.
		encoded, err := json.Marshal(update.tools)
		if err != nil {
			return err
		}
		if _, err := q.ExecContext(ctx,
			s.query(`UPDATE sessions SET disable_tools_json=? WHERE id=?`),
			string(encoded), update.id,
		); err != nil {
			return err
		}
	}
	return nil
}

// decodeStringList mirrors the session index's tolerant decode: a null, empty,
// unparsable or non-array value yields an empty list. It keeps the same
// string/number handling already used by sessions.Reader so both Go readers of
// disable_tools_json agree.
func decodeStringList(raw string) []string {
	if raw == "" {
		return nil
	}
	var list []any
	if json.Unmarshal([]byte(raw), &list) != nil {
		return nil
	}
	var out []string
	for _, v := range list {
		switch z := v.(type) {
		case string:
			out = append(out, z)
		case float64:
			out = append(out, fmt.Sprint(z))
		}
	}
	return out
}

func sameList(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

const envBucketUpsert = `INSERT INTO user_env_bucket(user_id,bucket,env_json,updated_at)
VALUES(?,?,?,CURRENT_TIMESTAMP)
ON CONFLICT(user_id,bucket) DO UPDATE SET env_json=excluded.env_json,updated_at=CURRENT_TIMESTAMP`

// EnvBucket returns the bucket's variables, or an empty map when the bucket is
// missing. A stored value that does not parse as a JSON object is also an empty
// map rather than an error: the Python reader degrades the same way, and a
// corrupt row must not make the settings page unopenable.
func (s *Store) EnvBucket(ctx context.Context, userID, bucket string) (map[string]string, error) {
	var raw sql.NullString
	err := s.DB.QueryRowContext(ctx,
		s.query(`SELECT env_json FROM user_env_bucket WHERE user_id=? AND bucket=?`),
		userID, bucket,
	).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return map[string]string{}, nil
	}
	if err != nil {
		return nil, err
	}
	env, _ := decodeEnv(raw.String)
	return env, nil
}

// EnvBuckets lists the user's buckets ordered by name. A row whose env_json
// does not parse is skipped entirely, matching the Python listing.
func (s *Store) EnvBuckets(ctx context.Context, userID string) ([]Bucket, error) {
	rows, err := s.DB.QueryContext(ctx,
		s.query(`SELECT bucket,env_json FROM user_env_bucket WHERE user_id=? ORDER BY bucket ASC`),
		userID,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	buckets := []Bucket{}
	for rows.Next() {
		var name string
		var raw sql.NullString
		if err := rows.Scan(&name, &raw); err != nil {
			return nil, err
		}
		env, ok := decodeEnv(raw.String)
		if !ok {
			continue
		}
		buckets = append(buckets, Bucket{Name: name, Env: env})
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return buckets, nil
}

func (s *Store) SetEnvBucket(ctx context.Context, userID, bucket string, env map[string]string) error {
	if env == nil {
		env = map[string]string{}
	}
	encoded, err := json.Marshal(env)
	if err != nil {
		return err
	}
	_, err = s.DB.ExecContext(ctx, s.query(envBucketUpsert), userID, bucket, string(encoded))
	return err
}

func (s *Store) DeleteEnvBucket(ctx context.Context, userID, bucket string) error {
	_, err := s.DB.ExecContext(ctx,
		s.query(`DELETE FROM user_env_bucket WHERE user_id=? AND bucket=?`), userID, bucket)
	return err
}

// decodeEnv reports whether the stored text was a usable JSON object. The
// single-bucket read turns a false into an empty map while the listing drops
// the row, which is the distinction the two Python readers make.
func decodeEnv(raw string) (map[string]string, bool) {
	env := map[string]string{}
	if raw == "" {
		return env, false
	}
	var parsed map[string]any
	if json.Unmarshal([]byte(raw), &parsed) != nil {
		return env, false
	}
	for name, value := range parsed {
		env[name] = stringifyEnvValue(value)
	}
	return env, true
}

// stringifyEnvValue mirrors Python's str(v) coercion in get_env_bucket. Only
// the string case is reachable through the write path; the rest exist so a
// hand-edited row degrades instead of disappearing.
func stringifyEnvValue(value any) string {
	switch z := value.(type) {
	case string:
		return z
	case bool:
		if z {
			return "True"
		}
		return "False"
	case nil:
		return "None"
	default:
		return fmt.Sprint(z)
	}
}
