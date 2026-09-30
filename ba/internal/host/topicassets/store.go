// Package topicassets owns shared topic storage. The storage is platform-owned
// and is never mounted into a sandbox. Schema is maintained by Python Alembic.
package topicassets

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/blade-hq/blade-agent/ba/internal/host/workspace"
)

const MaxFileSize int64 = 100 << 20
const MaxMessageLength = 2000

var (
	ErrNotFound       = errors.New("主题或资产不存在")
	ErrReadOnly       = errors.New("你在这个主题是只读成员，不能提交或修改资产")
	ErrInvalidPath    = errors.New("资产路径无效：请使用不含 .. 的相对路径")
	ErrTooLarge       = errors.New("单个文件不能超过 100MB")
	ErrMessageTooLong = errors.New("说明不能超过 2000 个字符")
	ErrNotEmpty       = errors.New("只能删除空文件夹，请先删除其中的文件")
	ErrNoTopic        = errors.New("这个会话没有关联主题")
	ErrSandboxOnly    = errors.New("主题资产仅支持沙盒会话")
)

type Entry struct {
	Path            string  `json:"path"`
	IsDir           bool    `json:"is_dir"`
	Size            int64   `json:"size"`
	SHA256          string  `json:"sha256"`
	SubmittedBy     string  `json:"submitted_by"`
	SubmittedByName string  `json:"submitted_by_name"`
	SessionID       *string `json:"session_id"`
	Message         string  `json:"message"`
	UpdatedAt       string  `json:"updated_at"`
}

type Store struct {
	DB         *sql.DB
	PostgreSQL bool
	Files      workspace.Resolver
}

func NewStore(db *sql.DB, postgres bool, root string) *Store {
	resolver := workspace.NewResolver(root)
	// Pin the configured platform workspace, then walk topics/id/files through
	// descriptor-relative no-follow helpers. Never choose a topic path as a new
	// trust root: its parent could otherwise already be a link.
	resolver.SessionWorkspace = func(context.Context, string) (string, error) { return root, nil }
	return &Store{DB: db, PostgreSQL: postgres, Files: resolver}
}

func ValidatePath(value string) error {
	if value == "" || len(value) > 2048 || !utf8.ValidString(value) || strings.ContainsAny(value, "\\:") || strings.HasPrefix(value, "/") {
		return ErrInvalidPath
	}
	parts := strings.Split(value, "/")
	if len(parts) > 16 {
		return ErrInvalidPath
	}
	for _, part := range parts {
		if part == "" || part == "." || part == ".." || len(part) > 255 || strings.HasPrefix(part, ".topic-") {
			return ErrInvalidPath
		}
		for _, r := range part {
			if unicode.IsControl(r) {
				return ErrInvalidPath
			}
		}
	}
	return nil
}

func ValidateMessage(message string) error {
	if !utf8.ValidString(message) || utf8.RuneCountInString(message) > MaxMessageLength {
		return ErrMessageTooLong
	}
	return nil
}

func validGroup(group string) bool {
	if !utf8.ValidString(group) {
		return false
	}
	for _, r := range group {
		if unicode.IsControl(r) {
			return false
		}
	}
	return group != "" && group != "." && group != ".." && !strings.ContainsAny(group, "/\\:\x00") && len(group) <= 255
}
func assetRoot(group string) string       { return "topics/" + group + "/files" }
func assetPath(group, name string) string { return assetRoot(group) + "/" + name }
func (s *Store) query(query string) string {
	if !s.PostgreSQL {
		return query
	}
	var b strings.Builder
	n := 0
	for _, r := range query {
		if r == '?' {
			n++
			fmt.Fprintf(&b, "$%d", n)
		} else {
			b.WriteRune(r)
		}
	}
	return b.String()
}

type querier interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

// requireRole mirrors Python ChatGroupStore.require_topic_role. The member
// row is the only authority; chat_groups.user_id is creation metadata only.
func (s *Store) requireRole(ctx context.Context, q querier, group, user, minimum string) (string, error) {
	if !validGroup(group) || user == "" {
		return "", ErrNotFound
	}
	var role string
	err := q.QueryRowContext(ctx, s.query(`SELECT role FROM chat_group_member WHERE group_id=? AND user_id=?`), group, user).Scan(&role)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrNotFound
	}
	if err != nil {
		return "", err
	}
	rank := map[string]int{"viewer": 1, "editor": 2, "owner": 3}
	if rank[role] == 0 {
		return "", ErrNotFound
	}
	if rank[role] < rank[minimum] {
		return "", ErrReadOnly
	}
	return role, nil
}
func (s *Store) RequireRole(ctx context.Context, group, user, minimum string) (string, error) {
	return s.requireRole(ctx, s.DB, group, user, minimum)
}

// ResolveSession always reads the current binding and membership. The calling
// identity must own the session; readable/shared-session grants do not suffice.
func (s *Store) ResolveSession(ctx context.Context, session, user, minimum string) (string, error) {
	var group, runtime sql.NullString
	err := s.DB.QueryRowContext(ctx, s.query(`SELECT s.chat_group_id,r.runtime_type FROM sessions s LEFT JOIN session_runtime r ON r.session_id=s.id WHERE s.id=? AND s.user_id=?`), session, user).Scan(&group, &runtime)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrNotFound
	}
	if err != nil {
		return "", err
	}
	if !group.Valid || group.String == "" {
		return "", ErrNoTopic
	}
	if !runtime.Valid || runtime.String != "sandbox" {
		return "", ErrSandboxOnly
	}
	if _, err := s.RequireRole(ctx, group.String, user, minimum); err != nil {
		return "", err
	}
	return group.String, nil
}

func (s *Store) lockWrite(ctx context.Context, group, user string, session *string) (*sql.Tx, error) {
	return s.lockGroup(ctx, group, user, "editor", session)
}

func (s *Store) lockGroup(ctx context.Context, group, user, minimum string, session *string) (*sql.Tx, error) {
	if !validGroup(group) {
		return nil, ErrNotFound
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	// Same row lock as Python claim_group: serializes with member removal and
	// topic deletion across workers and machines, including on SQLite.
	_, err = tx.ExecContext(ctx, s.query(`UPDATE chat_groups SET id=id WHERE id=?`), group)
	if err == nil {
		_, err = s.requireRole(ctx, tx, group, user, minimum)
	}
	if err == nil && session != nil {
		var linked, runtime sql.NullString
		err = tx.QueryRowContext(ctx, s.query(`SELECT s.chat_group_id,r.runtime_type FROM sessions s LEFT JOIN session_runtime r ON r.session_id=s.id WHERE s.id=? AND s.user_id=?`), *session, user).Scan(&linked, &runtime)
		if errors.Is(err, sql.ErrNoRows) {
			err = ErrNotFound
		} else if err == nil && (!linked.Valid || linked.String != group) {
			err = ErrNoTopic
		} else if err == nil && (!runtime.Valid || runtime.String != "sandbox") {
			err = ErrSandboxOnly
		}
	}
	if err != nil {
		tx.Rollback()
		return nil, err
	}
	return tx, nil
}

const entryColumns = `a.path,a.size,a.sha256,a.submitted_by,COALESCE(NULLIF(u.display_name,''),u.username,a.submitted_by),a.session_id,a.message,a.updated_at`

func scanEntry(row interface{ Scan(...any) error }) (Entry, error) {
	var e Entry
	var session sql.NullString
	err := row.Scan(&e.Path, &e.Size, &e.SHA256, &e.SubmittedBy, &e.SubmittedByName, &session, &e.Message, &e.UpdatedAt)
	if session.Valid {
		e.SessionID = &session.String
	}
	return e, err
}
func (s *Store) metadata(ctx context.Context, q querier, group, name string) (Entry, error) {
	e, err := scanEntry(q.QueryRowContext(ctx, s.query(`SELECT `+entryColumns+` FROM chat_group_asset a LEFT JOIN users u ON u.id=a.submitted_by WHERE a.group_id=? AND a.path=?`), group, name))
	if errors.Is(err, sql.ErrNoRows) {
		return e, ErrNotFound
	}
	return e, err
}

func (s *Store) List(ctx context.Context, group, user string) ([]Entry, error) {
	// Serialize the metadata + directory snapshot with publish/delete. This
	// also keeps internal write staging directories out of the asset tree.
	tx, err := s.lockGroup(ctx, group, user, "viewer", nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	rows, err := tx.QueryContext(ctx, s.query(`SELECT `+entryColumns+` FROM chat_group_asset a LEFT JOIN users u ON u.id=a.submitted_by WHERE a.group_id=? ORDER BY a.path`), group)
	if err != nil {
		return nil, err
	}
	entries := []Entry{}
	for rows.Next() {
		e, err := scanEntry(rows)
		if err != nil {
			rows.Close()
			return nil, err
		}
		entries = append(entries, e)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return nil, err
	}
	var walk func(string) error
	walk = func(dir string) error {
		raw := assetRoot(group)
		if dir != "" {
			raw += "/" + dir
		}
		children, err := s.Files.ReadDirectoryStrict(ctx, "", "topic-assets", raw)
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		for _, child := range children {
			if child.Type()&os.ModeSymlink != 0 {
				return workspace.ErrSymlink
			}
			if !child.IsDir() {
				continue
			}
			name := path.Join(dir, child.Name())
			if err := ValidatePath(name); err != nil {
				return err
			}
			entries = append(entries, Entry{Path: name, IsDir: true})
			if err := walk(name); err != nil {
				return err
			}
		}
		return nil
	}
	if err := walk(""); err != nil {
		return nil, err
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].Path < entries[j].Path })
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return entries, nil
}

func (s *Store) Open(ctx context.Context, group, user, name string) (*os.File, Entry, error) {
	tx, err := s.lockGroup(ctx, group, user, "viewer", nil)
	if err != nil {
		return nil, Entry{}, err
	}
	defer tx.Rollback()
	if err := ValidatePath(name); err != nil {
		return nil, Entry{}, err
	}
	e, err := s.metadata(ctx, tx, group, name)
	if err != nil {
		return nil, e, err
	}
	f, _, err := s.Files.OpenRegularStrict(ctx, "", "topic-assets", assetPath(group, name))
	if err != nil {
		return nil, e, err
	}
	if err = tx.Commit(); err != nil {
		f.Close()
		return nil, e, err
	}
	// The opened descriptor denotes this version even if a later writer replaces
	// it. Release the database lock before serving any bytes to the network.
	return f, e, nil
}

// boundedReader errors before an oversized file can replace its destination.
type boundedReader struct {
	source    io.Reader
	remaining int64
}

func (b *boundedReader) Read(p []byte) (int, error) {
	if int64(len(p)) > b.remaining+1 {
		p = p[:b.remaining+1]
	}
	n, err := b.source.Read(p)
	if int64(n) > b.remaining {
		return 0, ErrTooLarge
	}
	b.remaining -= int64(n)
	return n, err
}

func (s *Store) Put(ctx context.Context, group, user, name, message string, session *string, content io.Reader) (Entry, error) {
	if err := ValidatePath(name); err != nil {
		return Entry{}, err
	}
	if err := ValidateMessage(message); err != nil {
		return Entry{}, err
	}
	tx, err := s.lockWrite(ctx, group, user, session)
	if err != nil {
		return Entry{}, err
	}
	defer tx.Rollback()
	destination := assetPath(group, name)
	if err := s.Files.EnsureDirectory(ctx, "", "topic-assets", path.Dir(destination)); err != nil {
		return Entry{}, err
	}
	old, _, err := s.Files.OpenRegularStrict(ctx, "", "topic-assets", destination)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return Entry{}, err
	}
	if old != nil {
		defer old.Close()
	}
	hash := sha256.New()
	limited := &boundedReader{source: content, remaining: MaxFileSize}
	err = s.Files.WriteFileReader(ctx, "", "topic-assets", destination, io.TeeReader(limited, hash))
	if err != nil {
		return Entry{}, err
	}
	restore := func() error {
		if old != nil {
			_, seekErr := old.Seek(0, io.SeekStart)
			if seekErr != nil {
				return seekErr
			}
			return s.Files.WriteFileReader(context.WithoutCancel(ctx), "", "topic-assets", destination, old)
		}
		return s.Files.DeleteFileOrEmptyDirectory(context.WithoutCancel(ctx), "", "topic-assets", destination)
	}
	e := Entry{Path: name, Size: MaxFileSize - limited.remaining, SHA256: hex.EncodeToString(hash.Sum(nil)), SubmittedBy: user, SessionID: session, Message: message, UpdatedAt: time.Now().UTC().Format(time.RFC3339Nano)}
	_, err = tx.ExecContext(ctx, s.query(`INSERT INTO chat_group_asset (group_id,path,size,sha256,submitted_by,session_id,message,updated_at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(group_id,path) DO UPDATE SET size=excluded.size,sha256=excluded.sha256,submitted_by=excluded.submitted_by,session_id=excluded.session_id,message=excluded.message,updated_at=excluded.updated_at`), group, e.Path, e.Size, e.SHA256, user, session, message, e.UpdatedAt)
	if err == nil {
		e, err = s.metadata(ctx, tx, group, name)
	}
	if err != nil {
		return Entry{}, errors.Join(err, restore())
	}
	if err = tx.Commit(); err != nil {
		return Entry{}, errors.Join(err, restore())
	}
	return e, nil
}

func (s *Store) Mkdir(ctx context.Context, group, user, name string) (Entry, error) {
	if err := ValidatePath(name); err != nil {
		return Entry{}, err
	}
	tx, err := s.lockWrite(ctx, group, user, nil)
	if err != nil {
		return Entry{}, err
	}
	defer tx.Rollback()
	if err = s.Files.EnsureDirectory(ctx, "", "topic-assets", assetPath(group, name)); err != nil {
		return Entry{}, err
	}
	if err = tx.Commit(); err != nil {
		return Entry{}, err
	}
	return Entry{Path: name, IsDir: true}, nil
}

func (s *Store) Delete(ctx context.Context, group, user, name string) error {
	if err := ValidatePath(name); err != nil {
		return err
	}
	tx, err := s.lockWrite(ctx, group, user, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	target := assetPath(group, name)
	old, _, openErr := s.Files.OpenRegularStrict(ctx, "", "topic-assets", target)
	if old != nil {
		defer old.Close()
	}
	isDir := false
	if openErr != nil {
		children, dirErr := s.Files.ReadDirectoryStrict(ctx, "", "topic-assets", target)
		if dirErr != nil {
			return openErr
		}
		if len(children) > 0 {
			return ErrNotEmpty
		}
		isDir = true
	}
	if err = s.Files.DeleteFileOrEmptyDirectory(ctx, "", "topic-assets", target); err != nil {
		return err
	}
	restore := func() error {
		if isDir {
			return s.Files.EnsureDirectory(context.WithoutCancel(ctx), "", "topic-assets", target)
		}
		return s.Files.WriteFileReader(context.WithoutCancel(ctx), "", "topic-assets", target, old)
	}
	if !isDir {
		_, err = tx.ExecContext(ctx, s.query(`DELETE FROM chat_group_asset WHERE group_id=? AND path=?`), group, name)
	}
	if err != nil {
		return errors.Join(err, restore())
	}
	if err = tx.Commit(); err != nil {
		return errors.Join(err, restore())
	}
	return nil
}
