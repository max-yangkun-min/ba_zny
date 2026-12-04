package sessions

import (
	"bytes"
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/blade-hq/blade-agent/ba/internal/pycompat"
)

type Driver string

const (
	SQLite     Driver = "sqlite"
	PostgreSQL Driver = "postgres"
)

type Reader struct {
	db                     *sql.DB
	driver                 Driver
	userIDResolver         UserIDResolver
	userHomeProductionOnly bool
	refreshSearch          func()
}

func NewReader(db *sql.DB, driver Driver) *Reader { return &Reader{db: db, driver: driver} }

// SetUserIDResolver installs the server-owned OAuth-subject to storage-ID
// mapping used by workspace indexing.  Keeping the callback on the reader
// makes every search entry point use the same mapping as file handlers without
// coupling the sessions package to Blade OS or HTTP configuration. When
// productionOnly is true, an unavailable mapped mount is never replaced by a
// local workspace fallback.
func (r *Reader) SetUserIDResolver(resolver UserIDResolver, productionOnly bool) {
	if r != nil {
		r.userIDResolver = resolver
		r.userHomeProductionOnly = productionOnly
	}
}
func (r *Reader) bind(i int) string {
	if r.driver == PostgreSQL {
		return fmt.Sprintf("$%d", i)
	}
	return "?"
}

func parseTime(v any) (time.Time, error) {
	s, ok := v.(string)
	if !ok {
		b, ok := v.([]byte)
		if !ok {
			return time.Time{}, fmt.Errorf("timestamp is not text")
		}
		s = string(b)
	}
	t, err := time.Parse(time.RFC3339Nano, strings.Replace(s, "Z", "+00:00", 1))
	return t, err
}

const sessionColumns = `id,intent,status,created_at,updated_at,plan_summary,user_id,solution_id,solution_identity_json,biz_role_id,model,shared,replay_state,is_pinned,pinned_at,is_example,memory_enabled,is_persistent,is_headless,session_env,compaction_ratio,workspace_id,workspace_path,disable_tools_json,ba_version,sandbox_version,chat_group_id,initiator,parent_session_id,subagent_name,subagent_create_request_id,subagent_isolation,subagent_readonly,runtime_kind`

type sessionScanDest struct {
	x                                                         Session
	created, updated, tools                                   string
	pinned, identity, replay, env                             sql.NullString
	shared, pinnedFlag, example, memory, headless, persistent sql.NullBool
	ratio                                                     sql.NullFloat64
	runtimeKind                                               sql.NullString
	values                                                    []any
}

func newSessionScanDest(extras ...any) *sessionScanDest {
	d := &sessionScanDest{}
	d.values = []any{&d.x.ID, &d.x.Intent, &d.x.Status, &d.created, &d.updated, &d.x.PlanSummary, &d.x.UserID, &d.x.SolutionID, &d.identity, &d.x.BizRoleID, &d.x.Model, &d.shared, &d.replay, &d.pinnedFlag, &d.pinned, &d.example, &d.memory, &d.persistent, &d.headless, &d.env, &d.ratio, &d.x.WorkspaceID, &d.x.WorkspacePath, &d.tools, &d.x.BAVersion, &d.x.SandboxVersion, &d.x.ChatGroupID, &d.x.Initiator, &d.x.ParentSessionID, &d.x.SubagentName, &d.x.SubagentCreateRequestID, &d.x.SubagentIsolation, &d.x.SubagentReadonly, &d.runtimeKind}
	d.values = append(d.values, extras...)
	return d
}

func (d *sessionScanDest) finish() (Session, error) {
	x := d.x
	if d.identity.Valid {
		x.SolutionIdentity = json.RawMessage(d.identity.String)
	}
	if d.replay.Valid {
		x.ReplayState = json.RawMessage(d.replay.String)
	}
	if d.env.Valid {
		x.SessionEnv = json.RawMessage(d.env.String)
	}
	var err error
	if x.CreatedAt, err = parseTime(d.created); err != nil {
		return x, err
	}
	if x.UpdatedAt, err = parseTime(d.updated); err != nil {
		return x, err
	}
	if d.pinned.Valid {
		t, e := parseTime(d.pinned.String)
		if e != nil {
			return x, e
		}
		x.PinnedAt = &t
	}
	x.Shared = d.shared.Valid && d.shared.Bool
	x.IsPinned = d.pinnedFlag.Valid && d.pinnedFlag.Bool
	x.IsExample = d.example.Valid && d.example.Bool
	x.MemoryEnabled = !d.memory.Valid || d.memory.Bool
	if d.persistent.Valid {
		x.IsPersistent = &d.persistent.Bool
	}
	x.IsHeadless = d.headless.Valid && d.headless.Bool
	if d.ratio.Valid {
		x.CompactionRatio = &d.ratio.Float64
	}
	var list []any
	if json.Unmarshal([]byte(d.tools), &list) == nil {
		for _, v := range list {
			switch z := v.(type) {
			case string:
				x.DisableTools = append(x.DisableTools, z)
			case float64:
				x.DisableTools = append(x.DisableTools, fmt.Sprint(z))
			}
		}
	}
	// A row written before the column existed reads as empty; it was created by
	// the sandbox runtime, so that is the honest answer rather than an error.
	if d.runtimeKind.Valid && d.runtimeKind.String != "" {
		x.RuntimeKind = d.runtimeKind.String
	} else {
		x.RuntimeKind = RuntimeSandbox
	}
	return x, nil
}

func scanSession(s interface{ Scan(...any) error }) (Session, error) {
	d := newSessionScanDest()
	if err := s.Scan(d.values...); err != nil {
		return d.x, err
	}
	return d.finish()
}

func (r *Reader) Get(ctx context.Context, id string) (*Session, error) {
	q := `SELECT ` + sessionColumns + ` FROM sessions WHERE id=` + r.bind(1)
	s := r.db.QueryRowContext(ctx, q, id)
	x, e := scanSession(s)
	if errors.Is(e, sql.ErrNoRows) {
		return nil, nil
	}
	if e != nil {
		return nil, e
	}
	return &x, nil
}
func (r *Reader) List(ctx context.Context, o ListOptions) ([]Session, error) {
	q := `SELECT ` + sessionColumns + ` FROM sessions`
	where, args := r.sessionFilters(o)
	if len(where) > 0 {
		q += " WHERE " + strings.Join(where, " AND ")
	}
	if o.Console || len(o.LiveSessionIDs) > 0 {
		if len(o.LiveSessionIDs) == 0 {
			q += ` ORDER BY updated_at DESC, is_pinned DESC, pinned_at DESC, created_at DESC, id ASC`
			goto pagination
		}
		placeholders := make([]string, len(o.LiveSessionIDs))
		for i, id := range o.LiveSessionIDs {
			args = append(args, id)
			placeholders[i] = r.bind(len(args))
		}
		q += ` ORDER BY CASE WHEN id IN (` + strings.Join(placeholders, ",") + `) AND status IN ('created','running') THEN 0 ELSE 1 END, updated_at DESC, is_pinned DESC, pinned_at DESC, created_at DESC, id ASC`
	} else if o.SortByActivity {
		q += ` ORDER BY is_pinned DESC, pinned_at DESC, updated_at DESC, created_at DESC, id ASC`
	} else {
		q += ` ORDER BY is_pinned DESC, pinned_at DESC, created_at DESC, id ASC`
	}

pagination:
	if o.Limit > 0 {
		q += ` LIMIT ` + r.bind(len(args)+1) + ` OFFSET ` + r.bind(len(args)+2)
		args = append(args, o.Limit, o.Offset)
	}
	rows, e := r.db.QueryContext(ctx, q, args...)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	var out []Session
	for rows.Next() {
		x, e := scanSession(rows)
		if e != nil {
			return nil, e
		}
		out = append(out, x)
	}
	return out, rows.Err()
}
func (r *Reader) Count(ctx context.Context, o ListOptions) (int, error) {
	var n int
	q := `SELECT COUNT(*) FROM sessions`
	w, args := r.sessionFilters(o)
	if len(w) > 0 {
		q += " WHERE " + strings.Join(w, " AND ")
	}
	err := r.db.QueryRowContext(ctx, q, args...).Scan(&n)
	return n, err
}

func (r *Reader) sessionFilters(o ListOptions) ([]string, []any) {
	var args []any
	w := []string{`(sessions.parent_session_id IS NULL OR NOT sessions.subagent_readonly)`, `NOT EXISTS (SELECT 1 FROM scheduled_task_sessions st WHERE st.session_id=sessions.id)`}
	add := func(s string, v any) { args = append(args, v); w = append(w, s+r.bind(len(args))) }
	if o.ViewerUserID != nil {
		add("sessions.user_id = ", *o.ViewerUserID)
	} else if o.UserID != nil {
		add("sessions.user_id = ", *o.UserID)
	}
	if o.ChatGroupID != nil {
		if *o.ChatGroupID == "none" {
			w = append(w, "sessions.chat_group_id IS NULL")
		} else {
			add("sessions.chat_group_id = ", *o.ChatGroupID)
		}
	}
	if o.SolutionID != nil {
		prefix := solutionIdentityPrefix(*o.SolutionID)
		args = append(args, *o.SolutionID, prefix, prefix)
		w = append(w, "(sessions.solution_id = "+r.bind(len(args)-2)+" OR substr(sessions.solution_identity_json,1,length("+r.bind(len(args)-1)+")) = "+r.bind(len(args))+")")
	}
	if o.LegacyTemplatePrefix != nil {
		var alternatives []string
		for _, alias := range []struct{ template, solution string }{{"default", "general_chat"}, {"skill_editor", "skill_editor"}} {
			if !strings.HasPrefix(alias.template, *o.LegacyTemplatePrefix) {
				continue
			}
			identity, _ := CanonicalJSONMarshal(map[string]any{
				"solution_id": alias.solution, "source_ref": map[string]string{"source": "builtin", "name": alias.solution},
			})
			args = append(args, string(identity), alias.solution)
			alternatives = append(alternatives, "(sessions.solution_identity_json = "+r.bind(len(args)-1)+" OR ((sessions.solution_identity_json IS NULL OR sessions.solution_identity_json = '') AND sessions.solution_id = "+r.bind(len(args))+"))")
		}
		if len(alternatives) == 0 {
			w = append(w, "1 = 0")
		} else {
			w = append(w, "("+strings.Join(alternatives, " OR ")+")")
		}
	}
	if o.SolutionIdentityJSON != nil {
		add("sessions.solution_identity_json = ", *o.SolutionIdentityJSON)
	}
	return w, args
}

func (r *Reader) GetShare(ctx context.Context, token string) (*Share, error) {
	var s Share
	var c, expires sql.NullString
	var created string
	var revoked bool
	err := r.db.QueryRowContext(ctx, `SELECT token,session_id,created_by,created_at,expires_at,revoked FROM session_shares WHERE token=`+r.bind(1), token).Scan(&s.Token, &s.SessionID, &c, &created, &expires, &revoked)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if c.Valid {
		s.CreatedBy = &c.String
	}
	s.CreatedAt, err = parseTime(created)
	if err != nil {
		return nil, err
	}
	if expires.Valid {
		t, x := parseTime(expires.String)
		if x != nil {
			return nil, x
		}
		s.ExpiresAt = &t
	}
	s.Revoked = revoked
	return &s, nil
}

// CreateShare creates a URL-safe, 256-bit share token using the same
// algorithm as Python's secrets.token_urlsafe(32).  The session_shares table
// is owned by Alembic; this method deliberately only performs an INSERT and
// never attempts to create or migrate schema.
func (r *Reader) CreateShare(ctx context.Context, sessionID string, createdBy *string, ttl time.Duration, hasTTL bool) (string, error) {
	if hasTTL && ttl < 0 {
		return "", errors.New("share TTL must not be negative")
	}
	now := time.Now().UTC()
	createdAt := pycompat.ISOFormat(now.UTC())
	var expiresAt any
	if hasTTL {
		expiresAt = pycompat.ISOFormat(now.Add(ttl).UTC())
	}
	for attempt := 0; attempt < 5; attempt++ {
		raw := make([]byte, 32)
		if _, err := rand.Read(raw); err != nil {
			return "", fmt.Errorf("generate share token: %w", err)
		}
		token := base64.RawURLEncoding.EncodeToString(raw)
		var creator any
		if createdBy != nil {
			creator = *createdBy
		}
		_, err := r.db.ExecContext(ctx,
			`INSERT INTO session_shares (token,session_id,created_by,created_at,expires_at,revoked) VALUES (`+
				r.bind(1)+`,`+r.bind(2)+`,`+r.bind(3)+`,`+r.bind(4)+`,`+r.bind(5)+`,`+r.bind(6)+`)`,
			token, sessionID, creator, createdAt, expiresAt, false,
		)
		if err == nil {
			return token, nil
		}
		if !isUniqueConstraint(err) {
			return "", err
		}
	}
	return "", errors.New("failed to allocate unique share token")
}

// RevokeShare marks a share as revoked.  If sessionID is non-empty, the
// update is scoped to that session so a caller cannot revoke another
// session's token after passing an owner check for its own session.
func (r *Reader) RevokeShare(ctx context.Context, token, sessionID string) (bool, error) {
	q := `UPDATE session_shares SET revoked=` + r.bind(1) + ` WHERE token=` + r.bind(2)
	args := []any{true, token}
	if sessionID != "" {
		q += ` AND session_id=` + r.bind(3)
		args = append(args, sessionID)
	}
	result, err := r.db.ExecContext(ctx, q, args...)
	if err != nil {
		return false, err
	}
	n, err := result.RowsAffected()
	return n > 0, err
}

func isUniqueConstraint(err error) bool {
	if err == nil {
		return false
	}
	s := strings.ToLower(err.Error())
	return strings.Contains(s, "unique constraint") ||
		strings.Contains(s, "duplicate key") ||
		strings.Contains(s, "duplicate entry")
}

func (r *Reader) ListShares(ctx context.Context, id string) ([]Share, error) {
	rows, e := r.db.QueryContext(ctx, `SELECT token,session_id,created_by,created_at,expires_at,revoked FROM session_shares WHERE session_id=`+r.bind(1)+` ORDER BY created_at DESC`, id)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	var out []Share
	for rows.Next() {
		var s Share
		var c, expires sql.NullString
		var created string
		var rev bool
		if err := rows.Scan(&s.Token, &s.SessionID, &c, &created, &expires, &rev); err != nil {
			return nil, err
		}
		parsed, err := parseTime(created)
		if err != nil {
			return nil, err
		}
		s.CreatedAt = parsed
		if c.Valid {
			s.CreatedBy = &c.String
		}
		if expires.Valid {
			t, x := parseTime(expires.String)
			if x != nil {
				return nil, x
			}
			s.ExpiresAt = &t
		}
		s.Revoked = rev
		out = append(out, s)
	}
	return out, rows.Err()
}
func (r *Reader) Migration(ctx context.Context, name string) (*IndexMigration, error) {
	var m IndexMigration
	var applied string
	e := r.db.QueryRowContext(ctx, `SELECT name,version,applied_at FROM session_index_migrations WHERE name=`+r.bind(1), name).Scan(&m.Name, &m.Version, &applied)
	if errors.Is(e, sql.ErrNoRows) {
		return nil, nil
	}
	if e != nil {
		return nil, e
	}
	m.AppliedAt, e = parseTime(applied)
	return &m, e
}
func (r *Reader) RequireMigration(ctx context.Context, name string, current int) error {
	m, e := r.Migration(ctx, name)
	if e != nil {
		return e
	}
	if m != nil && m.Version > current {
		return fmt.Errorf("%w: %s=%d (supported %d)", ErrWorkspaceVersionTooNew, name, m.Version, current)
	}
	return nil
}

func (r *Reader) GetExtraInfo(ctx context.Context, id string) (*ExtraInfo, error) {
	var x ExtraInfo
	var raw, created, updated string
	err := r.db.QueryRowContext(ctx, `SELECT session_id,extra_json,created_at,updated_at FROM session_extra_info WHERE session_id=`+r.bind(1), id).Scan(&x.SessionID, &raw, &created, &updated)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	value, decodeErr := decodeJSONObject([]byte(raw))
	if decodeErr != nil {
		value = map[string]any{}
	}
	x.Extra, _ = marshalJSON(value)
	x.CreatedAt, err = parseTime(created)
	if err != nil {
		return nil, err
	}
	x.UpdatedAt, err = parseTime(updated)
	return &x, err
}

// UpsertExtraInfo replaces the complete extra object and rebuilds the task
// lookup rows in the same transaction.  This mirrors SessionIndex's Python
// semantics: created_at is retained on update, updated_at advances, and task
// references from the previous value are removed before inserting the new set.
func (r *Reader) UpsertExtraInfo(ctx context.Context, id string, extra json.RawMessage) (*ExtraInfo, error) {
	value, err := decodeJSONObject(extra)
	if err != nil {
		return nil, err
	}
	canonical, err := marshalJSON(value)
	if err != nil {
		return nil, err
	}
	now := time.Now().UTC().Truncate(time.Microsecond)
	nowText := pycompat.ISOFormat(now)

	tx, err := r.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	var createdText string
	err = tx.QueryRowContext(ctx,
		`SELECT created_at FROM session_extra_info WHERE session_id=`+r.bind(1), id,
	).Scan(&createdText)
	if errors.Is(err, sql.ErrNoRows) {
		createdText = nowText
	} else if err != nil {
		return nil, err
	}
	upsert := `INSERT INTO session_extra_info (session_id,extra_json,created_at,updated_at) VALUES (` +
		r.bind(1) + `,` + r.bind(2) + `,` + r.bind(3) + `,` + r.bind(4) +
		`) ON CONFLICT (session_id) DO UPDATE SET extra_json=excluded.extra_json, updated_at=excluded.updated_at`
	if _, err = tx.ExecContext(ctx, upsert, id, string(canonical), createdText, nowText); err != nil {
		return nil, err
	}
	if _, err = tx.ExecContext(ctx,
		`DELETE FROM session_extra_task_index WHERE session_id=`+r.bind(1), id,
	); err != nil {
		return nil, err
	}
	for _, taskID := range extractTaskIDs(value) {
		_, err = tx.ExecContext(ctx,
			`INSERT INTO session_extra_task_index (task_id,session_id,created_at,updated_at) VALUES (`+
				r.bind(1)+`,`+r.bind(2)+`,`+r.bind(3)+`,`+r.bind(4)+`)`,
			taskID, id, nowText, nowText,
		)
		if err != nil {
			return nil, err
		}
	}
	if err = tx.Commit(); err != nil {
		return nil, err
	}
	created, err := parseTime(createdText)
	if err != nil {
		return nil, err
	}
	return &ExtraInfo{SessionID: id, Extra: canonical, CreatedAt: created, UpdatedAt: now}, nil
}

// FindExtraInfoByTaskID returns rows in the same newest-first order as the
// Python task index query.  Filtering by task_id is exact; callers perform the
// session visibility check before serializing a result.
func (r *Reader) FindExtraInfoByTaskID(ctx context.Context, taskID string) ([]ExtraInfo, error) {
	rows, err := r.db.QueryContext(ctx,
		`SELECT i.session_id,i.extra_json,i.created_at,i.updated_at
		 FROM session_extra_task_index x
		 JOIN session_extra_info i ON i.session_id=x.session_id
		 WHERE x.task_id=`+r.bind(1)+` ORDER BY x.updated_at DESC`, taskID,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var result []ExtraInfo
	for rows.Next() {
		var item ExtraInfo
		var raw, createdText, updatedText string
		if err := rows.Scan(&item.SessionID, &raw, &createdText, &updatedText); err != nil {
			return nil, err
		}
		value, decodeErr := decodeJSONObject([]byte(raw))
		if decodeErr != nil {
			continue
		}
		item.Extra, err = marshalJSON(value)
		if err != nil {
			return nil, err
		}
		item.CreatedAt, err = parseTime(createdText)
		if err != nil {
			return nil, err
		}
		item.UpdatedAt, err = parseTime(updatedText)
		if err != nil {
			return nil, err
		}
		result = append(result, item)
	}
	return result, rows.Err()
}

func decodeJSONObject(raw []byte) (map[string]any, error) {
	if !utf8.Valid(raw) {
		return nil, errors.New("invalid JSON UTF-8")
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	var value any
	if err := decoder.Decode(&value); err != nil {
		return nil, err
	}
	var trailing any
	if err := decoder.Decode(&trailing); err != io.EOF {
		if err == nil {
			return nil, errors.New("extra must contain one JSON object")
		}
		return nil, err
	}
	object, ok := value.(map[string]any)
	if !ok {
		return nil, errors.New("extra must be a JSON object")
	}
	return object, nil
}

func marshalJSON(value any) ([]byte, error) {
	var out bytes.Buffer
	encoder := json.NewEncoder(&out)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(out.Bytes(), []byte{'\n'}), nil
}

func extractTaskIDs(value any) []string {
	seen := make(map[string]struct{})
	var visit func(any)
	visit = func(item any) {
		switch x := item.(type) {
		case map[string]any:
			for key, child := range x {
				if key == "task_id" {
					if text := taskIDString(child); text != "" {
						seen[text] = struct{}{}
					}
				}
				visit(child)
			}
		case []any:
			for _, child := range x {
				visit(child)
			}
		}
	}
	visit(value)
	result := make([]string, 0, len(seen))
	for id := range seen {
		result = append(result, id)
	}
	sort.Strings(result)
	return result
}

func taskIDString(value any) string {
	return strings.TrimSpace(pycompat.StrOrEmpty(value))
}

func solutionPrefix(id string) string {
	prefix := solutionIdentityPrefix(id)
	return strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(prefix)
}

func solutionIdentityPrefix(id string) string {
	var b strings.Builder
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(id)
	value := strings.TrimSuffix(b.String(), "\n")
	value = restoreJSONLineSeparators(value)
	return `{"solution_id":` + value[:len(value)-1] + `",`
}

// CanonicalJSONMarshal is the persistence codec used for Solution identities.
// It mirrors Python's json.dumps(..., ensure_ascii=False, sort_keys=True,
// separators=(",", ":")): encoding/json gives us deterministic map-key
// ordering and compact separators, while SetEscapeHTML(false) preserves the
// non-ASCII/user-visible characters that Python stores literally. Go still
// escapes U+2028/U+2029 for JavaScript safety; restoreJSONLineSeparators only
// restores those escapes when they represent an actual rune (and leaves a
// literal backslash-u sequence untouched).
func CanonicalJSONMarshal(value any) ([]byte, error) {
	var b strings.Builder
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(value); err != nil {
		return nil, err
	}
	encoded := strings.TrimSuffix(b.String(), "\n")
	return []byte(restoreJSONLineSeparators(encoded)), nil
}

func restoreJSONLineSeparators(value string) string {
	var b strings.Builder
	for i := 0; i < len(value); {
		if i+6 <= len(value) && value[i] == '\\' && (value[i+1:i+6] == "u2028" || value[i+1:i+6] == "u2029") {
			slashes := 0
			for j := i - 1; j >= 0 && value[j] == '\\'; j-- {
				slashes++
			}
			if slashes%2 == 0 {
				if value[i+1] == 'u' && value[i+5] == '8' {
					b.WriteRune('\u2028')
				} else {
					b.WriteRune('\u2029')
				}
				i += 6
				continue
			}
		}
		b.WriteByte(value[i])
		i++
	}
	return b.String()
}
