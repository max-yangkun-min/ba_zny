package server

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"path"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/blade-hq/blade-agent/ba/internal/host/workspace"
)

const fileOpenerOpenPath = "/api/sessions/{session_id}/file-openers:open"
const fileOpenerCallPath = "/api/sessions/{session_id}/file-openers:call"

type fileOpenerToken struct {
	User    string `json:"user"`
	Session string `json:"session"`
	Plugin  string `json:"plugin"`
	Server  string `json:"server"`
	Opener  string `json:"opener"`
	Path    string `json:"path"`
	Exp     int64  `json:"exp"`
}

var errFileOpenerTokenExpired = errors.New("文件打开授权已过期，请重新打开")

func signFileOpener(key string, value fileOpenerToken) string {
	data, _ := json.Marshal(value)
	payload := base64.RawURLEncoding.EncodeToString(data)
	mac := hmac.New(sha256.New, []byte(key))
	mac.Write([]byte(payload))
	return payload + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}
func verifyFileOpener(key, token string, id sessionmcp.Identity, now time.Time) (fileOpenerToken, error) {
	var value fileOpenerToken
	payload, signature, ok := strings.Cut(token, ".")
	mac := hmac.New(sha256.New, []byte(key))
	mac.Write([]byte(payload))
	sig, err := base64.RawURLEncoding.DecodeString(signature)
	if !ok || key == "" || err != nil || !hmac.Equal(sig, mac.Sum(nil)) {
		return value, errors.New("文件打开授权已失效，请重新打开")
	}
	data, err := base64.RawURLEncoding.DecodeString(payload)
	if err != nil || json.Unmarshal(data, &value) != nil || value.User != id.UserID || value.Session != id.SessionID || !sessionFilePath(value.Path) || value.Plugin == "" || value.Server == "" || value.Opener == "" {
		return value, errors.New("文件打开授权已失效，请重新打开")
	}
	if value.Exp <= now.Unix() {
		return value, errFileOpenerTokenExpired
	}
	return value, nil
}

type fileOpenerHandler struct {
	Identity   consoleIdentity
	Owner      func(context.Context, string) (sessionmcp.Identity, error)
	Opener     func(context.Context, sessionmcp.Identity, string, string) (sessionmcp.FileOpener, error)
	Resolve    func(context.Context, string) (*workspace.PinnedRoot, error)
	Dispatcher *sessionmcp.Dispatcher
	Key        string
}

func openerError(w http.ResponseWriter, status int, message string) {
	writeUserJSON(w, status, map[string]any{"error": message})
}
func openerFailure(w http.ResponseWriter, err error) {
	status := 400
	if errors.Is(err, sessionmcp.ErrPluginNotEnabled) {
		status = 409
	}
	openerError(w, status, err.Error())
}
func openerResolver(pin *workspace.PinnedRoot) workspace.Resolver {
	resolver := workspace.NewResolver(pin.Path())
	resolver.SessionWorkspace = func(context.Context, string) (string, error) { return pin.Path(), nil }
	resolver.TrustedSessionWorkspace = func(context.Context, string) (*workspace.PinnedRoot, error) { return pin, nil }
	return resolver
}
func openerRevision(ctx context.Context, resolver workspace.Resolver, id sessionmcp.Identity, name string) (string, error) {
	file, info, err := resolver.OpenRegularStrict(ctx, id.UserID, id.SessionID, name)
	if err != nil {
		return "", errors.New("文件不可读取")
	}
	defer file.Close()
	if info.Size() > pluginFileLimit {
		return "", errors.New("文件超过大小限额")
	}
	hash := sha256.New()
	n, err := io.Copy(hash, &boundedPluginReader{reader: file, ctx: ctx, remaining: pluginFileLimit})
	if err != nil || n > pluginFileLimit {
		return "", errors.New("文件读取失败或超过大小限额")
	}
	return hex.EncodeToString(hash.Sum(nil)[:16]), nil
}
func (h *fileOpenerHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	auth.ApplyCORS(w, r)
	w.Header().Set("Cache-Control", "no-store")
	user, _, err := h.Identity(r.Context(), r)
	if err != nil {
		openerError(w, 401, "请先登录")
		return
	}
	id, err := h.Owner(r.Context(), r.PathValue("session_id"))
	if err != nil || id.UserID != user {
		openerError(w, 403, "无权使用此会话的文件")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Minute)
	defer cancel()
	if strings.HasSuffix(r.URL.Path, "file-openers:open") {
		h.open(ctx, w, r, id)
	} else {
		h.call(ctx, w, r, id)
	}
}
func decodeOpener(w http.ResponseWriter, r *http.Request, value any) bool {
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<20))
	decoder.DisallowUnknownFields()
	if decoder.Decode(value) != nil {
		openerError(w, 400, "文件打开请求格式无效")
		return false
	}
	return true
}
func (h *fileOpenerHandler) open(ctx context.Context, w http.ResponseWriter, r *http.Request, id sessionmcp.Identity) {
	var in struct {
		Plugin string `json:"plugin"`
		Opener string `json:"opener"`
		Path   string `json:"path"`
	}
	if !decodeOpener(w, r, &in) {
		return
	}
	if !sessionFilePath(in.Path) {
		openerError(w, 400, "请选择会话内的文件")
		return
	}
	opener, err := h.Opener(ctx, id, in.Plugin, in.Opener)
	if err != nil {
		openerFailure(w, err)
		return
	}
	matches := false
	for _, extension := range opener.Extensions {
		matches = matches || strings.ToLower(path.Ext(in.Path)) == extension
	}
	if !matches {
		openerError(w, 400, "此打开方式不支持该文件类型")
		return
	}
	pin, err := h.Resolve(ctx, id.SessionID)
	if err != nil {
		openerError(w, 400, "文件不可读取")
		return
	}
	defer pin.Close()
	revision, err := openerRevision(ctx, openerResolver(pin), id, in.Path)
	if err != nil {
		openerFailure(w, err)
		return
	}
	source := "plugin:" + in.Plugin + "/" + opener.Server
	resource, err := h.Dispatcher.ReadAppResource(ctx, id, source, opener.Resource)
	if err != nil {
		openerFailure(w, err)
		return
	}
	tools, err := h.Dispatcher.Inspect(ctx, id, source, sessionmcp.WebPurpose)
	if err != nil {
		openerFailure(w, err)
		return
	}
	names := make([]string, 0, len(tools))
	for _, tool := range tools {
		names = append(names, tool.Name)
	}
	if h.Key == "" {
		openerError(w, 400, "文件打开服务暂不可用")
		return
	}
	token := signFileOpener(h.Key, fileOpenerToken{User: id.UserID, Session: id.SessionID, Plugin: in.Plugin, Server: opener.Server, Opener: in.Opener, Path: in.Path, Exp: time.Now().Add(time.Hour).Unix()})
	writeUserJSON(w, 200, map[string]any{"token": token, "title": opener.Label, "html": resource.HTML, "resourceMeta": resource.Meta, "appToolNames": names, "file": map[string]string{"path": in.Path, "name": path.Base(in.Path), "revision": revision}})
}
func (h *fileOpenerHandler) call(ctx context.Context, w http.ResponseWriter, r *http.Request, id sessionmcp.Identity) {
	var in struct {
		Token        string         `json:"token"`
		RequestID    string         `json:"request_id"`
		Name         string         `json:"name"`
		Arguments    map[string]any `json:"arguments"`
		File         string         `json:"file"`
		BaseRevision string         `json:"base_revision"`
	}
	if !decodeOpener(w, r, &in) {
		return
	}
	token, err := verifyFileOpener(h.Key, in.Token, id, time.Now())
	if errors.Is(err, errFileOpenerTokenExpired) {
		writeUserJSON(w, 403, map[string]any{"error": err.Error(), "code": "file_opener_token_expired"})
		return
	}
	if err != nil {
		openerError(w, 403, err.Error())
		return
	}
	files, err := openerFileRequest(token, in.File, in.BaseRevision)
	if err != nil {
		openerFailure(w, err)
		return
	}
	var readRevision string
	if in.File == "read" {
		pin, err := h.Resolve(ctx, id.SessionID)
		if err != nil {
			openerFailure(w, err)
			return
		}
		readRevision, err = openerRevision(ctx, openerResolver(pin), id, token.Path)
		pin.Close()
		if err != nil {
			openerFailure(w, err)
			return
		}
		// Capture the baseline when authorizing the read. The small window before
		// the plugin actually downloads the file is accepted, as with open.
	}
	ctx = sessionmcp.WithFileRequest(ctx, files)
	ctx = sessionmcp.WithInvocation(ctx, sessionmcp.Invocation{RequestID: in.RequestID})
	result, err := h.Dispatcher.Run(ctx, id, "plugin:"+token.Plugin+"/"+token.Server, in.Name, in.Arguments, sessionmcp.WebPurpose, "", sessionmcp.RunOptions{AppOnly: true})
	if err != nil {
		openerFailure(w, err)
		return
	}
	if result.AppResponse == nil {
		openerError(w, 400, "插件未返回操作结果")
		return
	}
	out := map[string]any{"response": result.AppResponse}
	if in.File == "read" && !result.AppResponse.IsError {
		out["file"] = map[string]string{"revision": readRevision}
	}
	if in.File == "save" && !result.AppResponse.IsError {
		meta, _ := result.AppResponse.Meta[sessionmcp.Namespace+"file_result"].(map[string]any)
		artifact, _ := meta["artifact"].(map[string]any)
		output, _ := artifact["file_path"].(string)
		if !sessionFilePath(output) || !strings.HasPrefix(output, "plugin-output/") || len(strings.Split(output, "/")) != 3 || path.Base(output) != path.Base(token.Path) {
			openerError(w, 400, "插件未上传保存文件")
			return
		}
		pin, err := h.Resolve(ctx, id.SessionID)
		if err != nil {
			openerError(w, 400, "文件不可保存，产物已保留")
			return
		}
		defer pin.Close()
		revision, err := saveOpenerFile(ctx, openerResolver(pin), id, token.Path, output, in.BaseRevision)
		if errors.Is(err, errOpenerConflict) {
			writeUserJSON(w, 409, map[string]any{"error": "文件在打开后被修改，请重新加载", "output_path": output})
			return
		}
		if err != nil {
			openerFailure(w, err)
			return
		}
		meta["changed_paths"] = []string{token.Path}
		artifact["file_path"] = token.Path
		out["file"] = map[string]string{"revision": revision}
	}
	writeUserJSON(w, 200, out)
}
func openerFileRequest(token fileOpenerToken, mode, revision string) (sessionmcp.FileRequest, error) {
	switch mode {
	case "":
		return sessionmcp.FileRequest{}, nil
	case "read":
		return sessionmcp.FileRequest{Read: []string{token.Path}}, nil
	case "save":
		data, err := hex.DecodeString(revision)
		if err != nil || len(data) != 16 {
			return sessionmcp.FileRequest{}, errors.New("保存时需要文件版本，请重新打开")
		}
		return sessionmcp.FileRequest{Write: path.Base(token.Path)}, nil
	default:
		return sessionmcp.FileRequest{}, errors.New("文件操作无效")
	}
}

var errOpenerConflict = errors.New("文件在打开后被修改，请重新加载")

func saveOpenerFile(ctx context.Context, resolver workspace.Resolver, id sessionmcp.Identity, target, output, base string) (string, error) {
	produced, info, err := resolver.OpenRegularStrict(ctx, id.UserID, id.SessionID, output)
	if err != nil {
		return "", errors.New("插件未上传保存文件")
	}
	defer produced.Close()
	if info.Size() > pluginFileLimit {
		return "", errors.New("文件超过大小限额")
	}
	// Sandbox writers do not take gateway locks. Compare immediately before the
	// existing temporary-file + atomic replacement; the small race is accepted.
	current, err := openerRevision(ctx, resolver, id, target)
	if err != nil || current != base {
		return "", errOpenerConflict
	}
	if err = resolver.WriteFileReader(ctx, id.UserID, id.SessionID, target, &boundedPluginReader{reader: produced, ctx: ctx, remaining: pluginFileLimit}); err != nil {
		return "", errors.New("文件未保存，产物已保留")
	}
	_ = produced.Close()
	revision, err := openerRevision(ctx, resolver, id, target)
	if err != nil {
		return "", err
	}
	if err = resolver.Delete(ctx, id.UserID, id.SessionID, path.Dir(output)); err != nil {
		return "", errors.New("文件已保存，产物目录未清理")
	}
	return revision, nil
}
