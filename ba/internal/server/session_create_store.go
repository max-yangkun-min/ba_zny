package server

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

var (
	errCreateGroupChanged   = errors.New("聊天分组不存在或正在删除")
	errCreateAnonymousLimit = errors.New("匿名对话已达上限，请稍后重试；系统会清理最早的已停止对话")
)

type createSessionStore struct {
	db        *sql.DB
	postgres  bool
	workspace string
	activity  sessions.StorageActivity
}

type createdSession struct {
	id, owner, creator, home    string
	model, group, workspacePath string
	parentDepth                 int
	request                     createSessionRequest
	solution                    createSessionSolution
	memory                      bool
	pluginSelection             []string
	baVersion, sandboxVersion   string
}

type createSessionSolution struct {
	Identity json.RawMessage `json:"identity"`
	Role     string          `json:"role"`
	Mode     string          `json:"mode"`
	Init     bool            `json:"init"`
	setup    map[string]any
}

type createQuery interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

type createTransaction interface {
	createQuery
	ExecContext(context.Context, string, ...any) (sql.Result, error)
}

func (s *createSessionStore) groupMember(ctx context.Context, db createQuery, group, user string) (bool, error) {
	var allowed bool
	err := db.QueryRowContext(ctx, `SELECT EXISTS (
		SELECT 1 FROM chat_groups g JOIN chat_group_member m ON m.group_id=g.id
		WHERE g.id=$1 AND m.user_id=$2
	)`, group, user).Scan(&allowed)
	return allowed, err
}

func (s *createSessionStore) parentDepth(ctx context.Context, owner, parent string) (int, error) {
	var allowed bool
	if err := s.db.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM sessions WHERE id=$1 AND user_id=$2)", parent, owner).Scan(&allowed); err != nil {
		return 0, err
	}
	if !allowed {
		return 0, createError(409, "父会话不存在或不属于当前用户")
	}
	for depth := 1; depth <= 3; depth++ {
		var data string
		err := s.db.QueryRowContext(ctx, "SELECT extra_json FROM session_extra_info WHERE session_id=$1", parent).Scan(&data)
		if errors.Is(err, sql.ErrNoRows) {
			return depth, nil
		}
		if err != nil {
			return 0, err
		}
		var extra struct {
			Parent string `json:"parent_session_id"`
		}
		_ = json.Unmarshal([]byte(data), &extra)
		if extra.Parent == "" {
			return depth, nil
		}
		parent = extra.Parent
	}
	return 0, createError(409, "会话链深度已超过 3 层，请从当前会话继续操作")
}

func (s *createSessionStore) createLayout(session *createdSession, catalog json.RawMessage) (func() error, error) {
	root := filepath.Join(s.workspace, session.id)
	if err := os.Mkdir(root, 0o700); err != nil {
		return nil, err
	}
	owned := []string{root}
	cleanup := func() error {
		var err error
		for _, directory := range owned {
			err = errors.Join(err, os.RemoveAll(directory))
		}
		return err
	}
	runtimeParent := filepath.Join(session.home, ".blade", "runtime")
	if err := os.MkdirAll(runtimeParent, 0o700); err != nil {
		return cleanup, err
	}
	runtime := filepath.Join(runtimeParent, session.id)
	if err := os.Mkdir(runtime, 0o700); err != nil {
		return cleanup, err
	}
	owned = append(owned, runtime)
	meta := filepath.Join(root, ".blade")
	for _, directory := range []string{
		filepath.Join(root, "workspace"), filepath.Join(meta, "history"), filepath.Join(meta, "forks"),
		filepath.Join(meta, "trace"), filepath.Join(runtime, "skills"), filepath.Join(runtime, "artifacts"),
		filepath.Join(runtime, "bg_logs"), filepath.Join(runtime, "bg_tasks"),
	} {
		if err := os.MkdirAll(directory, 0o700); err != nil {
			return cleanup, err
		}
	}
	if err := os.WriteFile(filepath.Join(runtime, "version"), []byte("1\n"), 0o600); err != nil {
		return cleanup, err
	}
	data := map[string]any{
		"version": 1, "last_sync": time.Now().UTC().Format(time.RFC3339),
	}
	if err := writeCreateJSON(filepath.Join(runtime, "skills", ".sources.json"), data); err != nil {
		return cleanup, err
	}

	path := filepath.Join(session.home, "智能助手工作空间")
	directory := session.id
	session.workspacePath = containerWorkspacePath(session.id)
	if session.group != "" {
		path, directory = filepath.Join(session.home, "Groups"), session.group
		session.workspacePath = "/root/Groups/" + session.group
	}
	if err := os.MkdirAll(path, 0o700); err != nil {
		return cleanup, err
	}
	pathInfo, err := os.Lstat(path)
	if err != nil {
		return cleanup, err
	}
	if !pathInfo.IsDir() {
		return cleanup, errors.New("会话工作目录不能是软链接")
	}
	path = filepath.Join(path, directory)
	if session.group == "" {
		if err := os.Mkdir(path, 0o700); err != nil {
			return cleanup, err
		}
		owned = append(owned, path)
	} else if err := os.Mkdir(path, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
		return cleanup, err
	}
	info, err := os.Lstat(path)
	if err != nil {
		return cleanup, err
	}
	if !info.IsDir() {
		return cleanup, errors.New("分组工作目录不能是软链接")
	}
	if len(session.request.MCPSources) != 0 || session.request.SkipConfirmations {
		resources := filepath.Join(s.workspace, ".resource-meta", session.id)
		if err := os.MkdirAll(filepath.Dir(resources), 0o700); err != nil {
			return cleanup, err
		}
		if err := os.Mkdir(resources, 0o700); err != nil {
			return cleanup, err
		}
		owned = append(owned, resources)
		if err := writeCreateResources(resources, session.request, catalog); err != nil {
			return cleanup, err
		}
	}
	return cleanup, nil
}

func writeCreateResources(root string, request createSessionRequest, catalog json.RawMessage) error {
	if request.SkipConfirmations {
		if err := os.WriteFile(filepath.Join(root, "skip-confirmations"), nil, 0o600); err != nil {
			return err
		}
	}
	if len(request.MCPSources) == 0 {
		return nil
	}
	public := make([]createPublicMCPSource, 0, len(request.MCPSources))
	secrets := make(map[string]string)
	for _, source := range request.MCPSources {
		public = append(public, source.createPublicMCPSource)
		if source.BearerToken != nil {
			secrets[source.ID] = *source.BearerToken
		}
	}
	if len(catalog) == 0 {
		catalog = json.RawMessage(`{}`)
	}
	for name, value := range map[string]any{
		"mcp-credentials.json": secrets, "mcp-sources.json": public, "mcp-tool-catalog.json": catalog,
	} {
		if err := writeCreateJSON(filepath.Join(root, name), value); err != nil {
			return err
		}
	}
	return nil
}

func writeCreateJSON(path string, value any) error {
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return os.WriteFile(path, data, 0o600)
}

func (s *createSessionStore) writeHistory(ctx context.Context, session createdSession) error {
	if session.solution.setup != nil {
		path := filepath.Join(s.workspace, session.id, ".blade", "session-setup.json")
		if err := writeCreateJSON(path, session.solution.setup); err != nil {
			return err
		}
	}
	writer, err := sessions.OpenWriter(s.workspace, session.id, nil)
	if err != nil {
		return err
	}
	defer writer.Close()
	header := sessions.Entry{Kind: "session_header", ID: session.id, Model: session.model, Intent: session.request.Intent}
	header.EnableThinking = session.request.EnableThinking
	if _, err := writer.Append(ctx, header); err != nil {
		return err
	}
	if mode := session.solution.Mode; mode != "" && mode != "executing" {
		data, _ := json.Marshal(map[string]string{"from": "executing", "to": mode})
		_, err = writer.Append(ctx, sessions.Entry{Kind: "mode_change", LoopName: "root", Extra: map[string]json.RawMessage{"data": data}})
	}
	return err
}

// publish reports an unknown commit separately so the caller retains files
// that may already belong to a visible session.
func (s *createSessionStore) publish(ctx context.Context, session createdSession) (unknown bool, err error) {
	if s.postgres || !session.request.Anonymous {
		tx, err := s.db.BeginTx(ctx, nil)
		if err != nil {
			return false, err
		}
		defer tx.Rollback()
		if err := s.insert(ctx, tx, session); err != nil {
			return false, err
		}
		err = tx.Commit()
		return err != nil, err
	}

	connection, err := s.db.Conn(ctx)
	if err != nil {
		return false, err
	}
	defer connection.Close()
	if _, err := connection.ExecContext(ctx, "BEGIN IMMEDIATE"); err != nil {
		return false, err
	}
	defer connection.ExecContext(context.WithoutCancel(ctx), "ROLLBACK")
	if err := s.insert(ctx, connection, session); err != nil {
		return false, err
	}
	_, err = connection.ExecContext(ctx, "COMMIT")
	return err != nil, err
}

func (s *createSessionStore) insert(ctx context.Context, tx createTransaction, session createdSession) error {
	if session.group != "" {
		// Lock the group first. A separate membership read observes a removal
		// committed while the UPDATE was waiting.
		result, err := tx.ExecContext(ctx, "UPDATE chat_groups SET updated_at=updated_at WHERE id=$1", session.group)
		if err != nil {
			return err
		}
		n, err := result.RowsAffected()
		if err != nil {
			return err
		}
		member, err := s.groupMember(ctx, tx, session.group, session.owner)
		if err != nil {
			return err
		}
		if n == 0 || !member {
			return errCreateGroupChanged
		}
	}
	if session.request.Anonymous {
		if s.postgres {
			digest := sha256.Sum256([]byte("anonymous-quota:" + session.creator))
			if _, err := tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock($1)", int64(binary.BigEndian.Uint64(digest[:8]))); err != nil {
				return err
			}
		}
		var count int
		if err := tx.QueryRowContext(ctx, "SELECT count(*) FROM anonymous_sessions WHERE created_by=$1", session.creator).Scan(&count); err != nil {
			return err
		}
		if count >= 6 {
			return errCreateAnonymousLimit
		}
	}
	now := time.Now().UTC().Format("2006-01-02T15:04:05.000000-07:00")
	request := session.request
	disabled := make([]string, 0, len(request.DisableTools))
	for _, name := range request.DisableTools {
		if name = strings.TrimSpace(name); name != "" {
			disabled = append(disabled, name)
		}
	}
	disabledJSON, _ := json.Marshal(disabled)
	envValue := "{}"
	if len(request.Env) > 0 {
		env, _ := json.Marshal(request.Env)
		envValue = string(env)
	}
	selection, _ := json.Marshal(session.pluginSelection)

	columns := []string{
		"id", "intent", "status", "created_at", "updated_at", "user_id",
		"workspace_path", "disable_tools_json", "runtime_kind", "is_persistent", "model",
		"solution_identity_json", "biz_role_id", "initiator", "memory_enabled", "session_env",
		"compaction_ratio", "compaction_preference", "chat_group_id", "plugin_selection",
		"ba_version", "sandbox_version",
	}
	values := []any{
		session.id, request.Intent, "created", now, now, session.owner,
		session.workspacePath, string(disabledJSON), request.RuntimeKind, true, nullable(session.model),
		string(session.solution.Identity), nullable(session.solution.Role), request.Initiator, session.memory, envValue,
		request.CompactionRatio, request.CompactionPreference, nullable(session.group), string(selection),
		nullable(session.baVersion), nullable(session.sandboxVersion),
	}
	binds := make([]string, len(values))
	for i := range values {
		binds[i] = sqlBind(s.postgres, i+1)
	}
	_, err := tx.ExecContext(ctx, "INSERT INTO sessions("+strings.Join(columns, ",")+") VALUES ("+strings.Join(binds, ",")+")", values...)
	if err != nil {
		return err
	}
	extra := map[string]any{"created_by": "sandbox", "session_depth": session.parentDepth}
	if parent := derefString(request.ParentSessionID); parent != "" {
		extra["parent_session_id"] = parent
	}
	encoded, _ := json.Marshal(extra)
	if _, err := tx.ExecContext(ctx, "INSERT INTO session_extra_info(session_id,extra_json,created_at,updated_at) VALUES($1,$2,$3,$3)", session.id, string(encoded), now); err != nil {
		return err
	}
	if len(request.ExcludedComputers) != 0 {
		excluded, _ := json.Marshal(request.ExcludedComputers)
		items := "SELECT value FROM json_each($4)"
		if s.postgres {
			items = "SELECT jsonb_array_elements_text(CAST($4 AS jsonb))"
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO session_computers(session_id,daemon_id,user_id,enabled,created_at,updated_at)
			SELECT $1,id,$2,FALSE,$3,$3 FROM daemon_instances WHERE user_id=$2 AND id IN (`+items+")",
			session.id, session.owner, now, string(excluded),
		); err != nil {
			return err
		}
	}
	if request.Anonymous {
		_, err = tx.ExecContext(ctx, "INSERT INTO anonymous_sessions(session_id,created_by) VALUES($1,$2)", session.id, session.creator)
	}
	return err
}

func (s *createSessionStore) removeCreated(ctx context.Context, id, owner string) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	result, err := tx.ExecContext(ctx, "DELETE FROM sessions WHERE id=$1 AND user_id=$2", id, owner)
	if err != nil {
		return err
	}
	affected, err := result.RowsAffected()
	if err != nil || affected != 1 {
		return errors.Join(err, fmt.Errorf("session %s was no longer owned by the creation request", id))
	}
	for _, table := range []string{"session_extra_info", "session_computers"} {
		if _, err := tx.ExecContext(ctx, "DELETE FROM "+table+" WHERE session_id=$1", id); err != nil {
			return err
		}
	}
	return tx.Commit()
}
