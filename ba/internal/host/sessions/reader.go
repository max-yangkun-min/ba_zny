package sessions

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

type Driver string

const (
	SQLite     Driver = "sqlite"
	PostgreSQL Driver = "postgres"
)

type Reader struct {
	db     *sql.DB
	driver Driver
}

func NewReader(db *sql.DB, driver Driver) *Reader { return &Reader{db: db, driver: driver} }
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

const sessionColumns = `id,intent,status,created_at,updated_at,plan_summary,user_id,solution_id,solution_identity_json,biz_role_id,template_id,model,shared,primary_skill_id,bound_skill_id,replay_state,is_pinned,pinned_at,is_example,memory_enabled,is_persistent,is_headless,session_env,compaction_ratio,workspace_id,workspace_path,disable_tools_json,ba_version,sandbox_version,chat_project_id`

func scanSession(s interface{ Scan(...any) error }) (Session, error) {
	var x Session
	var created, updated, tools string
	var pinned sql.NullString
	var identity, replay, env sql.NullString
	var shared, pinnedFlag, example, memory, headless, persistent sql.NullBool
	var ratio sql.NullFloat64
	var vals [30]any
	vals[0], vals[1], vals[2], vals[3], vals[4], vals[5], vals[6], vals[7], vals[8], vals[9], vals[10], vals[11] = &x.ID, &x.Intent, &x.Status, &created, &updated, &x.PlanSummary, &x.UserID, &x.SolutionID, &identity, &x.BizRoleID, &x.TemplateID, &x.Model
	vals[12], vals[13], vals[14], vals[15], vals[16], vals[17], vals[18], vals[19], vals[20], vals[21], vals[22], vals[23], vals[24], vals[25], vals[26], vals[27], vals[28], vals[29] = &shared, &x.PrimarySkillID, &x.BoundSkillID, &replay, &pinnedFlag, &pinned, &example, &memory, &persistent, &headless, &env, &ratio, &x.WorkspaceID, &x.WorkspacePath, &tools, &x.BAVersion, &x.SandboxVersion, &x.ChatProjectID
	if err := s.Scan(vals[:]...); err != nil {
		return x, err
	}
	if identity.Valid {
		x.SolutionIdentity = json.RawMessage(identity.String)
	}
	if replay.Valid {
		x.ReplayState = json.RawMessage(replay.String)
	}
	if env.Valid {
		x.SessionEnv = json.RawMessage(env.String)
	}
	var err error
	if x.CreatedAt, err = parseTime(created); err != nil {
		return x, err
	}
	if x.UpdatedAt, err = parseTime(updated); err != nil {
		return x, err
	}
	if pinned.Valid {
		t, e := parseTime(pinned.String)
		if e != nil {
			return x, e
		}
		x.PinnedAt = &t
	}
	x.Shared = shared.Valid && shared.Bool
	x.IsPinned = pinnedFlag.Valid && pinnedFlag.Bool
	x.IsExample = example.Valid && example.Bool
	x.MemoryEnabled = !memory.Valid || memory.Bool
	if persistent.Valid {
		x.IsPersistent = &persistent.Bool
	}
	x.IsHeadless = headless.Valid && headless.Bool
	x.CompactionRatio = func() *float64 {
		if !ratio.Valid {
			return nil
		}
		return &ratio.Float64
	}()
	var list []any
	if json.Unmarshal([]byte(tools), &list) == nil {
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
			q += ` ORDER BY updated_at DESC, is_pinned DESC, pinned_at DESC, created_at DESC`
			goto pagination
		}
		placeholders := make([]string, len(o.LiveSessionIDs))
		for i, id := range o.LiveSessionIDs {
			args = append(args, id)
			placeholders[i] = r.bind(len(args))
		}
		q += ` ORDER BY CASE WHEN id IN (` + strings.Join(placeholders, ",") + `) AND status IN ('created','running') THEN 0 ELSE 1 END, updated_at DESC, is_pinned DESC, pinned_at DESC, created_at DESC`
	} else {
		q += ` ORDER BY is_pinned DESC, pinned_at DESC, created_at DESC`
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
	if o.UserID != nil {
		add("user_id = ", *o.UserID)
	}
	if o.ChatProjectID != nil {
		if *o.ChatProjectID == "none" {
			w = append(w, "chat_project_id IS NULL")
		} else {
			add("chat_project_id = ", *o.ChatProjectID)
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
	value, decodeErr := decodeJSONPreservingNumbers([]byte(raw))
	if decodeErr != nil {
		value = map[string]any{}
	}
	x.Extra, _ = json.Marshal(value)
	x.CreatedAt, err = parseTime(created)
	if err != nil {
		return nil, err
	}
	x.UpdatedAt, err = parseTime(updated)
	return &x, err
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
