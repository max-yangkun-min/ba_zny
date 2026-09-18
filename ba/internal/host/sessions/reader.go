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
	"math"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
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
func nullableString(v any) *string {
	if v == nil {
		return nil
	}
	s := fmt.Sprint(v)
	return &s
}
func rawJSON(v any) json.RawMessage {
	if v == nil {
		return nil
	}
	s := fmt.Sprint(v)
	x, err := decodeJSONPreservingNumbers([]byte(s))
	if err != nil {
		return nil
	}
	b, _ := json.Marshal(x)
	return b
}

// decodeJSONPreservingNumbers keeps Python's arbitrary-precision integers
// intact instead of converting them to float64 through interface{}.
func decodeJSONPreservingNumbers(data []byte) (any, error) {
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	var value any
	if err := dec.Decode(&value); err != nil {
		return nil, err
	}
	return value, nil
}
func boolValue(v any) bool {
	switch x := v.(type) {
	case bool:
		return x
	case int64:
		return x != 0
	case []byte:
		return string(x) == "1" || string(x) == "true"
	}
	return false
}

const sessionColumns = `id,intent,status,created_at,updated_at,plan_summary,user_id,solution_id,solution_identity_json,biz_role_id,template_id,model,shared,primary_skill_id,bound_skill_id,replay_state,is_pinned,pinned_at,is_example,memory_enabled,is_persistent,is_headless,session_env,compaction_ratio,workspace_id,workspace_path,disable_tools_json,ba_version,sandbox_version,chat_group_id,initiator`

type sessionScanDest struct {
	x                                                         Session
	created, updated, tools                                   string
	pinned, identity, replay, env                             sql.NullString
	shared, pinnedFlag, example, memory, headless, persistent sql.NullBool
	ratio                                                     sql.NullFloat64
	values                                                    []any
}

func newSessionScanDest(extras ...any) *sessionScanDest {
	d := &sessionScanDest{}
	d.values = []any{&d.x.ID, &d.x.Intent, &d.x.Status, &d.created, &d.updated, &d.x.PlanSummary, &d.x.UserID, &d.x.SolutionID, &d.identity, &d.x.BizRoleID, &d.x.TemplateID, &d.x.Model, &d.shared, &d.x.PrimarySkillID, &d.x.BoundSkillID, &d.replay, &d.pinnedFlag, &d.pinned, &d.example, &d.memory, &d.persistent, &d.headless, &d.env, &d.ratio, &d.x.WorkspaceID, &d.x.WorkspacePath, &d.tools, &d.x.BAVersion, &d.x.SandboxVersion, &d.x.ChatGroupID, &d.x.Initiator}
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
	var w []string
	add := func(s string, v any) { args = append(args, v); w = append(w, s+r.bind(len(args))) }
	if o.ViewerUserID != nil {
		// The general session list is owner-scoped. Shared/project-member access
		// is intentionally reserved for direct detail reads, so list pagination
		// cannot leak another user's metadata.
		add("user_id = ", *o.ViewerUserID)
	} else if o.UserID != nil {
		add("user_id = ", *o.UserID)
	}
	if o.ChatGroupID != nil {
		if *o.ChatGroupID == "none" {
			w = append(w, "chat_group_id IS NULL")
		} else {
			add("chat_group_id = ", *o.ChatGroupID)
		}
	}
	p, ok := normalizedPrefix(o.TemplatePrefix)
	if ok {
		esc := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(p)
		if p == "default" {
			args = append(args, esc+"%", `{"solution_id":"general_chat","source_ref":{"name":"general_chat","source":"builtin"}}`)
			w = append(w, "(template_id LIKE "+r.bind(len(args)-1)+" ESCAPE '\\' OR solution_identity_json = "+r.bind(len(args))+" OR (template_id IS NULL AND solution_identity_json IS NULL))")
		} else if p == "skill_editor" {
			args = append(args, esc+"%", `{"solution_id":"skill_editor","source_ref":{"name":"skill_editor","source":"builtin"}}`)
			w = append(w, "(template_id LIKE "+r.bind(len(args)-1)+" ESCAPE '\\' OR solution_identity_json = "+r.bind(len(args))+")")
		} else {
			add("template_id LIKE ", esc+"%")
			w[len(w)-1] += " ESCAPE '\\'"
		}
	}
	if o.SolutionID != nil {
		prefix := solutionIdentityPrefix(*o.SolutionID)
		args = append(args, *o.SolutionID, prefix, prefix)
		w = append(w, "(solution_id = "+r.bind(len(args)-2)+" OR substr(solution_identity_json,1,length("+r.bind(len(args)-1)+")) = "+r.bind(len(args))+")")
	}
	if o.SolutionIdentityJSON != nil {
		add("solution_identity_json = ", *o.SolutionIdentityJSON)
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
	createdAt := pythonTime(now)
	var expiresAt any
	if hasTTL {
		expiresAt = pythonTime(now.Add(ttl))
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

// pythonTime formats UTC timestamps like datetime.isoformat(): a zero
// microsecond omits the fractional part and a non-zero value uses six digits.
func pythonTime(t time.Time) string {
	t = t.UTC().Truncate(time.Microsecond)
	if t.Nanosecond() == 0 {
		return t.Format("2006-01-02T15:04:05+00:00")
	}
	return t.Format("2006-01-02T15:04:05.000000+00:00")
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

func (r *Reader) GetRuntime(ctx context.Context, id string) (*Runtime, error) {
	var x Runtime
	var bound string
	var daemon, agent, thread, home sql.NullString
	err := r.db.QueryRowContext(ctx, `SELECT session_id,runtime_type,daemon_id,agent_runtime_id,provider_thread_id,blade_home,bound_at FROM session_runtime WHERE session_id=`+r.bind(1), id).Scan(&x.SessionID, &x.RuntimeType, &daemon, &agent, &thread, &home, &bound)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	x.DaemonID, x.AgentRuntimeID, x.ProviderThreadID, x.BladeHome = nullPtr(daemon), nullPtr(agent), nullPtr(thread), nullPtr(home)
	x.BoundAt, err = parseTime(bound)
	return &x, err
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
	nowText := pythonISOTime(now)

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
		// The Python index skips a stale/malformed row whose stored JSON is not
		// an object, even when its task-index row still exists.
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

func pythonISOTime(value time.Time) string {
	// datetime.isoformat() uses timespec="auto": it omits the fractional
	// component when microseconds are zero and otherwise emits six digits.
	format := "2006-01-02T15:04:05-07:00"
	if value.Nanosecond()/1000 != 0 {
		format = "2006-01-02T15:04:05.000000-07:00"
	}
	return value.Format(format)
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
	// Keep the same two operations as Python's
	// ``str(item or "").strip()``.  In particular, False, zero and empty
	// containers do not create an index row, while True is rendered as
	// ``True`` (not Go's ``true``).
	if !pythonTruthy(value) {
		return ""
	}
	var text string
	switch x := value.(type) {
	case string:
		text = x
	case bool:
		text = strconv.FormatBool(x)
		if x {
			text = "True"
		}
	case json.Number:
		text = pythonNumberString(x)
	default:
		text = pythonRepr(x)
	}
	return strings.TrimSpace(text)
}

func pythonRepr(value any) string {
	switch x := value.(type) {
	case nil:
		return "None"
	case bool:
		if x {
			return "True"
		}
		return "False"
	case string:
		return pythonStringRepr(x)
	case json.Number:
		return pythonNumberString(x)
	case []any:
		parts := make([]string, len(x))
		for i, item := range x {
			parts[i] = pythonRepr(item)
		}
		return "[" + strings.Join(parts, ", ") + "]"
	case map[string]any:
		keys := make([]string, 0, len(x))
		for key := range x {
			keys = append(keys, key)
		}
		sort.Strings(keys)
		parts := make([]string, len(keys))
		for i, key := range keys {
			parts[i] = pythonStringRepr(key) + ": " + pythonRepr(x[key])
		}
		return "{" + strings.Join(parts, ", ") + "}"
	default:
		return fmt.Sprint(x)
	}
}

func pythonStringRepr(value string) string {
	// JSON strings are Unicode; Python's repr() keeps printable Unicode and
	// escapes quotes, backslashes and control characters.  A single-quoted
	// representation is sufficient for task-id stringification and matches
	// Python for the common values emitted by the session metadata.
	var b strings.Builder
	b.WriteByte('\'')
	for _, r := range value {
		switch r {
		case '\\':
			b.WriteString(`\\`)
		case '\'':
			b.WriteString(`\'`)
		case '\n':
			b.WriteString(`\n`)
		case '\r':
			b.WriteString(`\r`)
		case '\t':
			b.WriteString(`\t`)
		default:
			if r < 0x20 {
				fmt.Fprintf(&b, `\x%02x`, r)
			} else {
				b.WriteRune(r)
			}
		}
	}
	b.WriteByte('\'')
	return b.String()
}

func pythonTruthy(value any) bool {
	switch x := value.(type) {
	case nil:
		return false
	case bool:
		return x
	case string:
		return x != ""
	case json.Number:
		f, err := strconv.ParseFloat(x.String(), 64)
		if err == nil {
			return f != 0 && !math.IsNaN(f)
		}
		// ParseFloat cannot represent very large integers, but they are still
		// truthy in Python.  A lexical zero check handles those values without
		// sacrificing arbitrary-precision integer preservation.
		text := strings.TrimSpace(x.String())
		text = strings.TrimPrefix(text, "+")
		text = strings.TrimPrefix(text, "-")
		text = strings.TrimLeft(text, "0")
		text = strings.ReplaceAll(text, ".", "")
		text = strings.ReplaceAll(text, "e", "")
		text = strings.ReplaceAll(text, "E", "")
		text = strings.TrimLeft(text, "0")
		return text != ""
	case []any:
		return len(x) != 0
	case map[string]any:
		return len(x) != 0
	default:
		return true
	}
}

func pythonNumberString(value json.Number) string {
	text := value.String()
	// JSON integers are decoded as Python ints, so retain their exact decimal
	// spelling. Decimal/exponent forms are Python floats. Go's default `g`
	// formatting switches to scientific notation at 1e15, while Python keeps
	// fixed notation through (but not including) 1e16; use Python's formatting
	// thresholds explicitly.
	if !strings.ContainsAny(text, ".eE") {
		return text
	}
	f, err := strconv.ParseFloat(text, 64)
	if math.IsInf(f, 1) {
		return "inf"
	}
	if math.IsInf(f, -1) {
		return "-inf"
	}
	if err != nil {
		if f == 0 {
			// Underflow keeps the sign of the Python float and renders with a
			// fractional zero (for example, json.loads("1e-400") -> 0.0).
			return strconv.FormatFloat(f, 'f', 1, 64)
		}
		// ParseFloat reports range errors together with the correctly signed
		// infinity above. Any other malformed value cannot come from the JSON
		// decoder, but retaining the lexical value is safer than panicking.
		return text
	}
	if f == 0 {
		// Python's float spelling retains the sign and always includes .0.
		return strconv.FormatFloat(f, 'f', 1, 64)
	}
	abs := math.Abs(f)
	if abs >= 1e-4 && abs < 1e16 {
		result := strconv.FormatFloat(f, 'f', -1, 64)
		if !strings.Contains(result, ".") {
			result += ".0"
		}
		return result
	}
	result := strconv.FormatFloat(f, 'e', -1, 64)
	return normalizePythonExponent(result)
}

func normalizePythonExponent(value string) string {
	index := strings.IndexByte(value, 'e')
	if index < 0 {
		return value
	}
	mantissa, exponent := value[:index], value[index+1:]
	sign := ""
	if strings.HasPrefix(exponent, "+") || strings.HasPrefix(exponent, "-") {
		sign, exponent = exponent[:1], exponent[1:]
	}
	exponent = strings.TrimLeft(exponent, "0")
	if exponent == "" {
		exponent = "0"
	}
	// Python uses a two-digit exponent for values below 1e-4, while Go's
	// formatter already emits that spelling. Preserve it where needed and
	// otherwise remove only the redundant padding (e.g. e+016 -> e+16).
	if sign == "-" && len(exponent) == 1 {
		exponent = "0" + exponent
	}
	return mantissa + "e" + sign + exponent
}

func nullPtr(v sql.NullString) *string {
	if !v.Valid {
		return nil
	}
	return &v.String
}

func normalizedPrefix(value *string) (string, bool) {
	if value == nil {
		return "", false
	}
	v := strings.TrimSpace(*value)
	return v, v != ""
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
