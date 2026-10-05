package pluginconfig

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

var ErrForbidden = errors.New("只有组织管理员可以修改共享配置")
var ErrConflict = errors.New("配置已更新，请重新打开后保存")

type Identity struct {
	OrgID, UserID string
	Admin         bool
}
type Store struct {
	DB   *sql.DB
	Keys *Keys
}
type stored struct {
	Values   map[string]any
	Revision int64
	Status   string
}
type State struct {
	State       string              `json:"state"`
	Reason      *string             `json:"reason"`
	Schema      map[string]any      `json:"schema"`
	Values      map[string]any      `json:"values"`
	WriteOnly   []string            `json:"write_only"`
	Revision    *string             `json:"revision"`
	Errors      []map[string]string `json:"errors"`
	AuthStatus  string              `json:"auth_status"`
	GlobalReady bool                `json:"global_ready"`
}
type SetOperation struct {
	Path  string `json:"path"`
	Value any    `json:"value"`
}
type Update struct {
	ExpectedRevision *string        `json:"expected_revision"`
	Set              []SetOperation `json:"set"`
	Remove           []string       `json:"remove"`
}

func New(ctx context.Context, db *sql.DB, secrets, control string) (*Store, error) {
	var count int
	if err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM plugin_configuration`).Scan(&count); err != nil {
		return nil, err
	}
	keys, err := LoadKeys(secrets, control, count > 0)
	if err != nil {
		return nil, err
	}
	return &Store{db, keys}, nil
}
func address(id Identity, plugin, scope string) (owner string, aad []byte, err error) {
	if scope == "global" && id.OrgID == "" || id.UserID == "" || plugin == "" || scope != "global" && scope != "personal" {
		return "", nil, ErrForbidden
	}
	owner = id.UserID
	if scope == "global" {
		owner = id.OrgID
	}
	aad, _ = json.Marshal([]string{id.OrgID, owner, plugin, scope})
	return
}
func (s *Store) load(ctx context.Context, id Identity, plugin, scope string) (stored, error) {
	owner, aad, err := address(id, plugin, scope)
	if err != nil {
		return stored{}, err
	}
	value := stored{Values: map[string]any{}, Status: "login_required"}
	var ciphertext string
	err = s.DB.QueryRowContext(ctx, `SELECT ciphertext,revision,status FROM plugin_configuration WHERE org_id=$1 AND owner_id=$2 AND plugin_id=$3 AND scope=$4`, id.OrgID, owner, plugin, scope).Scan(&ciphertext, &value.Revision, &value.Status)
	if errors.Is(err, sql.ErrNoRows) {
		return value, nil
	}
	if err != nil {
		return value, err
	}
	raw, err := s.Keys.decrypt(ciphertext, aad)
	if err != nil {
		return value, err
	}
	if json.Unmarshal(raw, &value.Values) != nil {
		return value, ErrRestore
	}
	return value, nil
}
func (s *Store) Read(ctx context.Context, id Identity, plugin, scope string, c *Contract) (*State, error) {
	if scope == "global" && !id.Admin {
		return nil, ErrForbidden
	}
	state := &State{State: "not_required", Values: map[string]any{}, WriteOnly: []string{}, Errors: []map[string]string{}, AuthStatus: "ready", GlobalReady: true}
	if c == nil {
		return state, nil
	}
	v := stored{Values: map[string]any{}, Status: "ready"}
	var err error
	if c.HasScope(scope) {
		v, err = s.load(ctx, id, plugin, scope)
		if err != nil {
			return nil, err
		}
	} else {
		state.State = "not_required"
	}
	g := stored{Values: map[string]any{}, Status: "ready"}
	if c.HasScope("global") {
		g, err = s.load(ctx, id, plugin, "global")
		if err != nil {
			return nil, err
		}
	}
	state.GlobalReady = c.validate("global", g.Values) == nil
	state.Schema = c.ScopedSchema(scope)
	if c.HasScope(scope) {
		state.State = "configured"
	}
	state.AuthStatus = v.Status
	if v.Revision > 0 {
		r := strconv.FormatInt(v.Revision, 10)
		state.Revision = &r
	}
	if c.validate(scope, v.Values) != nil || scope == "personal" && len(c.ScopedSchema(scope)["properties"].(map[string]any)) > 0 && v.Status != "ready" {
		state.State = "required"
	}
	if scope == "personal" && !state.GlobalReady {
		state.State = "required"
		reason := "请联系管理员填写共享配置"
		state.Reason = &reason
	}
	if scope == "personal" && v.Status == "expired" {
		reason := "登录已过期，请重新填写"
		state.Reason = &reason
	}
	for name, value := range v.Values {
		f, ok := c.Fields[name]
		if !ok || f.Scope != scope {
			continue
		}
		pointer := "/" + strings.ReplaceAll(strings.ReplaceAll(name, "~", "~0"), "/", "~1")
		if f.Secret {
			state.WriteOnly = append(state.WriteOnly, pointer)
		} else {
			state.Values[name] = mask(value, childSchema(state.Schema, name), pointer, &state.WriteOnly)
		}
	}
	return state, nil
}

// Union branch declarations when redacting: even an inactive branch must not echo a secret.
func expandedSchemas(schema any) []map[string]any {
	node, ok := schema.(map[string]any)
	if !ok {
		return nil
	}
	out := []map[string]any{node}
	for _, key := range []string{"allOf", "anyOf", "oneOf"} {
		if branches, ok := node[key].([]any); ok {
			for _, branch := range branches {
				out = append(out, expandedSchemas(branch)...)
			}
		}
	}
	for _, key := range []string{"if", "then", "else"} {
		out = append(out, expandedSchemas(node[key])...)
	}
	return out
}
func childSchema(schema any, name string) any {
	branches := []any{}
	for _, node := range expandedSchemas(schema) {
		if props, ok := node["properties"].(map[string]any); ok {
			if child, ok := props[name]; ok {
				branches = append(branches, child)
			}
		}
		if child, ok := node["additionalProperties"].(map[string]any); ok {
			branches = append(branches, child)
		}
		if patterns, ok := node["patternProperties"].(map[string]any); ok {
			for pattern, child := range patterns {
				if matched, _ := regexp.MatchString(pattern, name); matched {
					branches = append(branches, child)
				}
			}
		}
	}
	return map[string]any{"allOf": branches}
}
func mask(value, schema any, path string, filled *[]string) any {
	for _, node := range expandedSchemas(schema) {
		if node["writeOnly"] == true {
			*filled = append(*filled, path)
			return nil
		}
	}
	switch v := value.(type) {
	case map[string]any:
		out := map[string]any{}
		for name, item := range v {
			pointer := path + "/" + strings.ReplaceAll(strings.ReplaceAll(name, "~", "~0"), "/", "~1")
			child := childSchema(schema, name)
			secret := false
			for _, node := range expandedSchemas(child) {
				secret = secret || node["writeOnly"] == true
			}
			if secret {
				*filled = append(*filled, pointer)
			} else {
				out[name] = mask(item, child, pointer, filled)
			}
		}
		return out
	case []any:
		out := make([]any, len(v))
		for i, item := range v {
			branches := []any{}
			for _, node := range expandedSchemas(schema) {
				if child, ok := node["items"]; ok {
					branches = append(branches, child)
				}
				if prefix, ok := node["prefixItems"].([]any); ok && i < len(prefix) {
					branches = append(branches, prefix[i])
				}
			}
			out[i] = mask(item, map[string]any{"allOf": branches}, fmt.Sprintf("%s/%d", path, i), filled)
		}
		return out
	}
	return value
}
func (s *Store) Update(ctx context.Context, id Identity, plugin, scope string, c *Contract, u Update) (*State, error) {
	if c == nil {
		return nil, ErrContract
	}
	if scope == "global" && !id.Admin {
		return nil, ErrForbidden
	}
	owner, aad, err := address(id, plugin, scope)
	if err != nil {
		return nil, err
	}
	previous, err := s.load(ctx, id, plugin, scope)
	if err != nil {
		return nil, err
	}
	if u.ExpectedRevision != nil && *u.ExpectedRevision != strconv.FormatInt(previous.Revision, 10) {
		return nil, ErrConflict
	}
	for _, op := range u.Set {
		if err = apply(previous.Values, op.Path, op.Value, false, c, scope); err != nil {
			return nil, err
		}
	}
	for _, path := range u.Remove {
		if err = apply(previous.Values, path, nil, true, c, scope); err != nil {
			return nil, err
		}
	}
	if err = c.validate(scope, previous.Values); err != nil {
		return nil, err
	}
	raw, err := json.Marshal(previous.Values)
	if err != nil {
		return nil, ErrContract
	}
	if len(raw) > 256<<10 {
		return nil, ErrContract
	}
	encrypted, err := s.Keys.encrypt(raw, aad)
	if err != nil {
		return nil, err
	}
	// Revision CAS protects both omitted-field preservation and expired-status reset.
	result, err := s.DB.ExecContext(ctx, `INSERT INTO plugin_configuration(org_id,owner_id,plugin_id,scope,ciphertext,revision,status) VALUES($1,$2,$3,$4,$5,1,'ready') ON CONFLICT(org_id,owner_id,plugin_id,scope) DO UPDATE SET ciphertext=excluded.ciphertext,revision=plugin_configuration.revision+1,status='ready' WHERE plugin_configuration.revision=$6`, id.OrgID, owner, plugin, scope, encrypted, previous.Revision)
	if err != nil {
		return nil, err
	}
	n, err := result.RowsAffected()
	if err != nil {
		return nil, err
	}
	if n == 0 {
		return nil, ErrConflict
	}
	return s.Read(ctx, id, plugin, scope, c)
}
func apply(values map[string]any, path string, value any, remove bool, c *Contract, scope string) error {
	if !strings.HasPrefix(path, "/") {
		return ErrContract
	}
	parts := strings.Split(path[1:], "/")
	for i, p := range parts {
		for n := 0; n < len(p); n++ {
			if p[n] == '~' {
				if n+1 >= len(p) || p[n+1] != '0' && p[n+1] != '1' {
					return ErrContract
				}
				n++
			}
		}
		parts[i] = strings.ReplaceAll(strings.ReplaceAll(p, "~1", "/"), "~0", "~")
	}
	f, ok := c.Fields[parts[0]]
	if !ok || f.Scope != scope {
		return ErrForbidden
	}
	props, _ := c.Schema["properties"].(map[string]any)
	_, err := edit(values, parts, value, remove, map[string]any{"properties": props})
	return err
}
func edit(node any, parts []string, value any, remove bool, schema any) (any, error) {
	declaration, _ := schema.(map[string]any)
	if node == nil {
		if remove {
			return node, nil
		}
		if declaration["type"] == "array" {
			node = []any{}
		} else {
			node = map[string]any{}
		}
	}
	last := len(parts) == 1
	switch target := node.(type) {
	case map[string]any:
		key := parts[0]
		if last {
			if remove {
				delete(target, key)
			} else {
				target[key] = value
			}
			return target, nil
		}
		props, _ := declaration["properties"].(map[string]any)
		next, err := edit(target[key], parts[1:], value, remove, props[key])
		if err != nil {
			return nil, err
		}
		if next != nil {
			target[key] = next
		}
		return target, nil
	case []any:
		i, err := strconv.Atoi(parts[0])
		if err != nil || i < 0 || strconv.Itoa(i) != parts[0] || i > len(target) {
			return nil, ErrContract
		}
		if last {
			if remove {
				if i < len(target) {
					target = append(target[:i], target[i+1:]...)
				}
			} else if i == len(target) {
				target = append(target, value)
			} else {
				target[i] = value
			}
			return target, nil
		}
		if i == len(target) {
			if remove {
				return target, nil
			}
			target = append(target, nil)
		}
		next, err := edit(target[i], parts[1:], value, remove, declaration["items"])
		if err != nil {
			return nil, err
		}
		target[i] = next
		return target, nil
	default:
		return nil, ErrContract
	}
}

type InvocationConfig struct {
	GlobalRevision, PersonalRevision int64
	GlobalEnv                        map[string]string
	Credentials                      map[string]any
	AuthStatus                       string
}

// Identity and contract come from the dispatcher's current authorized package, never tool arguments.
func (s *Store) LoadInvocationConfig(ctx context.Context, id Identity, plugin string, c *Contract) (*InvocationConfig, error) {
	out := &InvocationConfig{GlobalEnv: map[string]string{}, Credentials: map[string]any{}, AuthStatus: "ready"}
	if c == nil {
		return out, nil
	}
	g := stored{Values: map[string]any{}, Status: "ready"}
	p := stored{Values: map[string]any{}, Status: "ready"}
	var err error
	if c.HasScope("global") {
		g, err = s.load(ctx, id, plugin, "global")
		if err != nil {
			return nil, err
		}
	}
	if c.HasScope("personal") {
		p, err = s.load(ctx, id, plugin, "personal")
		if err != nil {
			return nil, err
		}
	}
	if c.validate("global", g.Values) != nil || c.validate("personal", p.Values) != nil {
		return nil, ErrRequired
	}
	out.GlobalRevision = g.Revision
	out.PersonalRevision = p.Revision
	out.GlobalEnv = c.Environment(g.Values)
	out.Credentials = p.Values
	if len(c.ScopedSchema("personal")["properties"].(map[string]any)) > 0 {
		out.AuthStatus = p.Status
	}
	return out, nil
}

// MarkAuthFailure ignores ordinary business errors and failures from an obsolete credential revision.
func (s *Store) MarkAuthFailure(ctx context.Context, id Identity, plugin string, revision int64, isError bool, meta map[string]any) error {
	auth, _ := meta[Namespace+"/auth"].(map[string]any)
	if !isError || auth["status"] != "login_required" {
		return nil
	}
	_, err := s.DB.ExecContext(ctx, `UPDATE plugin_configuration SET status='expired' WHERE org_id=$1 AND owner_id=$2 AND plugin_id=$3 AND scope='personal' AND revision=$4`, id.OrgID, id.UserID, plugin, revision)
	return err
}

// AuthStatuses never decrypts values and is safe for the directory/Context channel.
func (s *Store) AuthStatuses(ctx context.Context, id Identity) (map[string]string, error) {
	rows, err := s.DB.QueryContext(ctx, `SELECT plugin_id,status FROM plugin_configuration WHERE org_id=$1 AND owner_id=$2 AND scope='personal'`, id.OrgID, id.UserID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var plugin, status string
		if err = rows.Scan(&plugin, &status); err != nil {
			return nil, err
		}
		out[plugin] = status
	}
	return out, rows.Err()
}

// LoadGlobalConfig starts shared processes independently of personal login.
func (s *Store) LoadGlobalConfig(ctx context.Context, id Identity, plugin string, c *Contract) (map[string]string, int64, error) {
	if c == nil || !c.HasScope("global") {
		return map[string]string{}, 0, nil
	}
	global, err := s.load(ctx, id, plugin, "global")
	if err != nil {
		return nil, 0, err
	}
	if c.validate("global", global.Values) != nil {
		return nil, 0, ErrRequired
	}
	return c.Environment(global.Values), global.Revision, nil
}
