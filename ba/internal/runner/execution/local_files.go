package execution

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"github.com/blade-hq/blade-agent/ba/internal/host/workspace"
	"github.com/blade-hq/blade-agent/daemonrpc"
	textunicode "golang.org/x/text/encoding/unicode"
	"hash"
	"io"
	"os"
	"path"
	"strings"
)

func (s *lazySandbox) remoteForPath(name string) *sandbox {
	for _, m := range s.spec.SandboxSpec.Mounts {
		if !m.Volume && (path.Clean(name) == m.Target || strings.HasPrefix(path.Clean(name), strings.TrimSuffix(m.Target, "/")+"/")) {
			return nil
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.environment
}

// Mounts are supplied by the server's authorized session provider. Longest
// namespace wins, including the read-only builtin skills mount under /root.
func (s *lazySandbox) fileResolver(ctx context.Context, name string, write bool) (workspace.Resolver, string, error) {
	if err := ctx.Err(); err != nil {
		return workspace.Resolver{}, "", err
	}
	name = path.Clean(name)
	selected := -1
	for i, m := range s.spec.SandboxSpec.Mounts {
		if m.Volume {
			continue
		}
		if name == m.Target || strings.HasPrefix(name, strings.TrimSuffix(m.Target, "/")+"/") {
			if selected < 0 || len(m.Target) > len(s.spec.SandboxSpec.Mounts[selected].Target) {
				selected = i
			}
		}
	}
	if selected < 0 {
		return workspace.Resolver{}, "", errRuntimePath
	}
	m := s.spec.SandboxSpec.Mounts[selected]
	if write && m.Readonly {
		return workspace.Resolver{}, "", errors.New("平台技能和应用文件为只读")
	}
	relative := strings.TrimPrefix(strings.TrimPrefix(name, m.Target), "/")
	if relative == "" {
		relative = "."
	}
	resolver := workspace.NewResolver(m.Source)
	resolver.SessionWorkspace = func(context.Context, string) (string, error) { return m.Source, nil }
	if m.Target == "/root" {
		resolver.UserHome = func(context.Context, string, string) (string, error) { return m.Source, nil }
		relative = "/root/" + relative
	}
	return resolver, relative, nil
}
func (s *lazySandbox) openFile(ctx context.Context, name string) (*os.File, os.FileInfo, error) {
	r, p, err := s.fileResolver(ctx, name, false)
	if err != nil {
		return nil, nil, err
	}
	return r.OpenRegularStrict(ctx, s.spec.UserID, s.spec.SessionID, p)
}
func (s *lazySandbox) ReadFile(ctx context.Context, name string, maxBytes int) ([]byte, error) {
	if remote := s.remoteForPath(name); remote != nil {
		return remote.ReadFile(ctx, name, maxBytes)
	}
	file, _, err := s.openFile(ctx, name)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	var reader io.Reader = file
	if maxBytes > 0 {
		reader = io.LimitReader(file, int64(maxBytes)+1)
	}
	data, err := io.ReadAll(reader)
	if err != nil {
		return nil, err
	}
	if maxBytes > 0 && len(data) > maxBytes {
		return nil, fmt.Errorf("file exceeds daemon RPC limit: %d > %d", len(data), maxBytes)
	}
	return data, nil
}
func (s *lazySandbox) ReadWorkspaceFile(ctx context.Context, name, root string, maxBytes int) ([]byte, error) {
	if remote := s.remoteForPath(name); remote != nil {
		return remote.ReadWorkspaceFile(ctx, name, root, maxBytes)
	}
	if root == "" || !(name == path.Clean(root) || strings.HasPrefix(path.Clean(name), strings.TrimSuffix(path.Clean(root), "/")+"/")) {
		return nil, workspace.ErrOutsideRoot
	}
	return s.ReadFile(ctx, name, maxBytes)
}
func (s *lazySandbox) WriteFile(ctx context.Context, name string, data []byte, tags ...string) error {
	if remote := s.remoteForPath(name); remote != nil {
		return remote.WriteFile(ctx, name, data, tags...)
	}
	r, p, err := s.fileResolver(ctx, name, true)
	if err != nil {
		return err
	}
	if err = r.WriteFile(ctx, s.spec.UserID, s.spec.SessionID, p, data); err != nil {
		return err
	}
	if len(tags) > 0 {
		return r.SetFileTagsForUser(ctx, s.spec.UserID, s.spec.SessionID, p, tags)
	}
	return nil
}
func (s *lazySandbox) WriteWorkspaceFile(ctx context.Context, name, root string, data []byte, tags ...string) error {
	if remote := s.remoteForPath(name); remote != nil {
		return remote.WriteWorkspaceFile(ctx, name, root, data, tags...)
	}
	if root == "" || !(name == path.Clean(root) || strings.HasPrefix(path.Clean(name), strings.TrimSuffix(path.Clean(root), "/")+"/")) {
		return workspace.ErrOutsideRoot
	}
	return s.WriteFile(ctx, name, data, tags...)
}
func (s *lazySandbox) ReadText(ctx context.Context, name string, offset, limit int) (TextPage, error) {
	if remote := s.remoteForPath(name); remote != nil {
		return remote.ReadText(ctx, name, offset, limit)
	}
	file, _, err := s.openFile(ctx, name)
	if err != nil {
		return TextPage{}, err
	}
	defer file.Close()
	return daemonrpc.ReadTextPage(textunicode.UTF8.NewDecoder().Reader(file), offset, limit)
}
func (s *lazySandbox) Stat(ctx context.Context, name string) (FileInfo, error) {
	if remote := s.remoteForPath(name); remote != nil {
		return remote.Stat(ctx, name)
	}
	r, p, err := s.fileResolver(ctx, name, false)
	if err != nil {
		return FileInfo{}, err
	}
	info, err := r.StatStrict(ctx, s.spec.UserID, s.spec.SessionID, p)
	if errors.Is(err, os.ErrNotExist) {
		return FileInfo{CanonicalPath: name}, nil
	}
	if err != nil {
		return FileInfo{}, err
	}
	return FileInfo{Exists: true, IsDir: info.IsDir(), Size: info.Size(), CanonicalPath: name}, nil
}
func (s *lazySandbox) List(ctx context.Context, name string) ([]FileEntry, error) {
	if remote := s.remoteForPath(name); remote != nil {
		return remote.List(ctx, name)
	}
	r, p, err := s.fileResolver(ctx, name, false)
	if err != nil {
		return nil, err
	}
	entries, err := r.ReadDirectoryStrict(ctx, s.spec.UserID, s.spec.SessionID, p)
	if err != nil {
		return nil, err
	}
	result := make([]FileEntry, 0, len(entries))
	for _, entry := range entries {
		info, err := entry.Info()
		if err != nil {
			return nil, err
		}
		result = append(result, FileEntry{Name: entry.Name(), IsDir: info.IsDir(), Size: info.Size()})
	}
	return result, nil
}

type verifiedFile struct {
	*os.File
	ctx      context.Context
	digest   hash.Hash
	expected string
}

func (f *verifiedFile) Read(p []byte) (int, error) {
	if err := f.ctx.Err(); err != nil {
		return 0, err
	}
	n, err := f.File.Read(p)
	_, _ = f.digest.Write(p[:n])
	if err == io.EOF && hex.EncodeToString(f.digest.Sum(nil)) != f.expected {
		err = errors.New("file changed during read: checksum mismatch")
	}
	return n, err
}
func (s *lazySandbox) ReadFileStream(ctx context.Context, name string) (*FileStream, error) {
	if remote := s.remoteForPath(name); remote != nil {
		return remote.ReadFileStream(ctx, name)
	}
	file, info, err := s.openFile(ctx, name)
	if err != nil {
		return nil, err
	}
	digest := sha256.New()
	if _, err = io.Copy(digest, file); err != nil {
		file.Close()
		return nil, err
	}
	if _, err = file.Seek(0, io.SeekStart); err != nil {
		file.Close()
		return nil, err
	}
	checksum := hex.EncodeToString(digest.Sum(nil))
	return &FileStream{ReadCloser: &verifiedFile{File: file, ctx: ctx, digest: sha256.New(), expected: checksum}, Size: info.Size(), SHA256: checksum}, nil
}
