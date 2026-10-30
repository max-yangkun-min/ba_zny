package server

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/blade-hq/blade-agent/ba/internal/host/managedconnectors"
	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/blade-hq/blade-agent/ba/internal/host/workspace"
)

const pluginFilesPath = "/api/plugin-files/{operation}"
const pluginFileLimit = int64(64 << 20)

type pluginFileService struct {
	mu              sync.Mutex
	grants          map[string]*pluginFileGrant
	Origin          string
	ManagedBrokers  map[string]*managedconnectors.Broker
	ManagedIdentity func(context.Context, string) (pluginconfig.Identity, error)
	Resolve         func(context.Context, string) (*workspace.PinnedRoot, error)
}
type pluginFileGrant struct {
	call            *pluginFileCall
	operation, path string
	expires         time.Time
}
type pluginFileCall struct {
	service        *pluginFileService
	ctx            context.Context
	cancel         context.CancelFunc
	id             sessionmcp.Identity
	source, callID string
	resolver       workspace.Resolver
	pin            *workspace.PinnedRoot
	meta           map[string]any
	tokens         []string
	mu             sync.Mutex
	closed         bool
	artifact       map[string]any
	output         string
}

func fileNonce() string {
	var data [32]byte
	if _, err := rand.Read(data[:]); err != nil {
		panic(err)
	}
	return hex.EncodeToString(data[:])
}
func sessionFilePath(name string) bool {
	if name == "" || strings.HasPrefix(name, "/") || strings.ContainsAny(name, "\\\x00") {
		return false
	}
	for _, part := range strings.Split(name, "/") {
		if part == ".." || part == "." || part == "" {
			return false
		}
	}
	return true
}
func (s *pluginFileService) Begin(ctx context.Context, id sessionmcp.Identity, admitted sessionmcp.Admission, request sessionmcp.FileRequest) (sessionmcp.FileCall, error) {
	if admitted.Plugin == "" || len(request.Read) > 8 || s.Resolve == nil {
		return nil, errors.New("文件授权不可用")
	}
	for _, name := range request.Read {
		if !sessionFilePath(name) {
			return nil, workspace.ErrInvalidPath
		}
	}
	if request.Write != "" && (!sessionFilePath(request.Write) || strings.Contains(request.Write, "/") || strings.HasPrefix(request.Write, ".") || strings.ContainsFunc(request.Write, unicode.IsControl)) {
		return nil, workspace.ErrInvalidName
	}
	pin, err := s.Resolve(ctx, id.SessionID)
	if err != nil {
		return nil, err
	}
	callCtx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	c := &pluginFileCall{service: s, ctx: callCtx, cancel: cancel, id: id, source: admitted.ID, callID: fileNonce(), pin: pin, meta: map[string]any{}}
	c.resolver = workspace.NewResolver(pin.Path())
	c.resolver.SessionWorkspace = func(context.Context, string) (string, error) { return pin.Path(), nil }
	c.resolver.TrustedSessionWorkspace = func(context.Context, string) (*workspace.PinnedRoot, error) { return pin, nil }
	for _, name := range request.Read {
		file, info, err := c.resolver.OpenRegularStrict(ctx, id.UserID, id.SessionID, name)
		if err != nil {
			c.Close()
			return nil, err
		}
		file.Close()
		if info.Size() > pluginFileLimit {
			c.Close()
			return nil, errors.New("文件过大")
		}
	}
	if admitted.ManagedArtifactFiles {
		if s.ManagedBrokers[admitted.Plugin] == nil || s.ManagedIdentity == nil {
			c.Close()
			return nil, errors.New("托管文件传输暂不可用")
		}
		if request.Write != "" {
			c.output = path.Join("plugin-output", c.callID, request.Write)
		}
		context.AfterFunc(callCtx, c.Close)
		return &managedArtifactCall{pluginFileCall: c, request: request, broker: s.ManagedBrokers[admitted.Plugin]}, nil
	}
	expires, _ := callCtx.Deadline()
	grant := func(operation, name string) map[string]any {
		token := fileNonce()
		s.mu.Lock()
		if s.grants == nil {
			s.grants = map[string]*pluginFileGrant{}
		}
		s.grants[token] = &pluginFileGrant{call: c, operation: operation, path: name, expires: expires}
		s.mu.Unlock()
		c.tokens = append(c.tokens, token)
		return map[string]any{"url": strings.TrimRight(s.Origin, "/") + "/api/plugin-files/" + operation, "token": token, "path": name, "max_bytes": pluginFileLimit, "expires_at": expires.UTC().Format(time.RFC3339)}
	}
	var reads []map[string]any
	for _, name := range request.Read {
		reads = append(reads, grant("read", name))
	}
	c.meta["call_id"], c.meta["read"] = c.callID, reads
	if request.Write != "" {
		c.output = path.Join("plugin-output", c.callID, request.Write)
		c.meta["write"] = grant("write", c.output)
	}
	context.AfterFunc(callCtx, c.Close)
	return c, nil
}
func (c *pluginFileCall) Secrets() []string    { return append([]string(nil), c.tokens...) }
func (c *pluginFileCall) Meta() map[string]any { return c.meta }
func (c *pluginFileCall) Finish() (map[string]any, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed || c.ctx.Err() != nil {
		return nil, errors.New("文件授权已失效")
	}
	if c.output == "" {
		return nil, nil
	}
	if c.artifact == nil {
		return nil, errors.New("插件未上传产物")
	}
	return map[string]any{"workspace_changed": true, "changed_paths": []string{c.output}, "artifact": c.artifact}, nil
}
func (c *pluginFileCall) Close() {
	c.cancel()
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return
	}
	c.closed = true
	c.service.mu.Lock()
	for _, token := range c.tokens {
		delete(c.service.grants, token)
	}
	c.service.mu.Unlock()
	c.pin.Close()
}

type boundedPluginReader struct {
	reader          io.Reader
	ctx             context.Context
	remaining, size int64
}

func (b *boundedPluginReader) Read(p []byte) (int, error) {
	if err := b.ctx.Err(); err != nil {
		return 0, err
	}
	if int64(len(p)) > b.remaining+1 {
		p = p[:b.remaining+1]
	}
	n, err := b.reader.Read(p)
	b.remaining -= int64(n)
	b.size += int64(n)
	if b.remaining < 0 {
		return n, errors.New("文件超过大小限额")
	}
	if b.ctx.Err() != nil {
		return n, b.ctx.Err()
	}
	return n, err
}
func (s *pluginFileService) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	operation := r.PathValue("operation")
	if (operation != "read" || r.Method != http.MethodGet) && (operation != "write" || r.Method != http.MethodPut) {
		writeJSONError(w, 405, "文件操作无效")
		return
	}
	if !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ") {
		writeJSONError(w, 403, "文件授权已失效，请重新发起操作")
		return
	}
	token := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	s.mu.Lock()
	grant := s.grants[token]
	if grant != nil && grant.operation == operation {
		delete(s.grants, token)
	} else {
		grant = nil
	}
	s.mu.Unlock()
	if grant == nil {
		writeJSONError(w, 403, "文件授权已失效，请重新发起操作")
		return
	}
	c := grant.call
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed || c.ctx.Err() != nil || !time.Now().Before(grant.expires) {
		writeJSONError(w, 403, "文件授权已失效，请重新发起操作")
		return
	}
	controller := http.NewResponseController(w)
	_ = controller.SetReadDeadline(grant.expires)
	_ = controller.SetWriteDeadline(grant.expires)
	stop := context.AfterFunc(c.ctx, func() { _ = r.Body.Close() })
	defer stop()
	w.Header().Set("Cache-Control", "no-store")
	if operation == "read" {
		file, info, err := c.resolver.OpenRegularStrict(c.ctx, c.id.UserID, c.id.SessionID, grant.path)
		if err != nil {
			writeJSONError(w, 400, "会话文件暂不可读取，请重新发起操作")
			return
		}
		defer file.Close()
		if info.Size() > pluginFileLimit {
			writeJSONError(w, 413, "文件超过大小限额")
			return
		}
		w.Header().Set("Content-Type", workspace.ContentType(grant.path))
		w.Header().Set("Content-Length", strconv.FormatInt(info.Size(), 10))
		if _, err := io.CopyN(w, &boundedPluginReader{reader: file, ctx: c.ctx, remaining: pluginFileLimit}, info.Size()); err != nil {
			panic(http.ErrAbortHandler)
		}
		return
	}
	reader := &boundedPluginReader{reader: http.MaxBytesReader(w, r.Body, pluginFileLimit+1), ctx: c.ctx, remaining: pluginFileLimit}
	if err := c.resolver.WriteFileReader(c.ctx, c.id.UserID, c.id.SessionID, grant.path, reader); err != nil {
		writeJSONError(w, 400, "产物上传未完成，请重新发起操作")
		return
	}
	c.artifact = map[string]any{"file_path": grant.path, "title": path.Base(grant.path), "content_type": workspace.ContentType(grant.path), "size": reader.size, "content": ""}
	writeJSON(w, 200, c.artifact)
}
