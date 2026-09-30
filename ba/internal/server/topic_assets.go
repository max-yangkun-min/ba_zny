package server

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"os"
	"path"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/topicassets"
	"github.com/blade-hq/blade-agent/ba/internal/host/workspace"
)

const (
	topicAssetsPath       = "/api/chat-groups/{group_id}/assets"
	topicAssetFilePath    = topicAssetsPath + "/file"
	topicAssetUploadPath  = topicAssetsPath + "/upload"
	topicAssetFoldersPath = topicAssetsPath + "/folders"
	topicAgentFilesPath   = "/api/topic-agent/files"
	topicAgentContentPath = topicAgentFilesPath + "/content"
	topicAgentSubmitPath  = topicAgentFilesPath + "/submit"
)

type TopicAssetHandlers struct {
	Store                 *topicassets.Store
	Auth                  *auth.Client
	SessionFiles          workspace.Resolver
	CheckWorkspaceVersion WorkspaceVersionChecker
}

type topicAssetList struct {
	GroupID string              `json:"group_id"`
	Items   []topicassets.Entry `json:"items"`
}

func (h *TopicAssetHandlers) Handler() http.Handler {
	if h.Auth == nil || h.Store == nil || h.Store.DB == nil {
		return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			writeJSONError(w, http.StatusServiceUnavailable, "主题资产暂时不可用")
		})
	}
	return auth.RequireAuthenticated(h.Auth, http.HandlerFunc(h.serve))
}

func (h *TopicAssetHandlers) serve(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "private, no-store")
	user, ok := auth.UserIDFromContext(r.Context())
	if !ok {
		writeJSONError(w, 401, "Unauthorized")
		return
	}
	group := r.PathValue("group_id")
	agent := strings.HasPrefix(r.URL.Path, topicAgentFilesPath)
	minimum := "viewer"
	if r.Method != http.MethodGet {
		minimum = "editor"
	}
	var session *string
	var submit struct {
		SessionID  string `json:"session_id"`
		Path       string `json:"path"`
		TargetPath string `json:"target_path"`
		Message    string `json:"message"`
	}
	if agent {
		id := r.URL.Query().Get("session_id")
		if r.URL.Path == topicAgentSubmitPath {
			if !decodeTopicBody(w, r, &submit) {
				return
			}
			id = submit.SessionID
		}
		var err error
		group, err = h.Store.ResolveSession(r.Context(), id, user, minimum)
		if err != nil {
			writeTopicAssetError(w, err)
			return
		}
		session = &id
	} else {
		if _, err := h.Store.RequireRole(r.Context(), group, user, minimum); err != nil {
			writeTopicAssetError(w, err)
			return
		}
	}
	switch {
	case r.Method == http.MethodGet && (r.URL.Path == topicAgentFilesPath || strings.HasSuffix(r.URL.Path, "/assets")):
		entries, err := h.Store.List(r.Context(), group, user)
		if err != nil {
			writeTopicAssetError(w, err)
			return
		}
		// Session ids stay private provenance, never shared navigation targets.
		for i := range entries {
			entries[i].SessionID = nil
		}
		writeTopicJSON(w, topicAssetList{GroupID: group, Items: entries})
	case r.Method == http.MethodGet && (r.URL.Path == topicAgentContentPath || strings.HasSuffix(r.URL.Path, "/assets/file")):
		h.read(w, r, group, user)
	case r.Method == http.MethodPost && r.URL.Path == topicAgentSubmitPath:
		h.submit(w, r, group, user, session, submit.Path, submit.TargetPath, submit.Message)
	case r.Method == http.MethodPost && (r.URL.Path == topicAgentFilesPath || strings.HasSuffix(r.URL.Path, "/assets/upload")):
		h.upload(w, r, group, user, session)
	case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/assets/folders"):
		var body struct {
			Path string `json:"path"`
		}
		if !decodeTopicBody(w, r, &body) {
			return
		}
		entry, err := h.Store.Mkdir(r.Context(), group, user, body.Path)
		if err != nil {
			writeTopicAssetError(w, err)
			return
		}
		writeTopicJSON(w, map[string]any{"file": entry})
	case r.Method == http.MethodDelete && strings.HasSuffix(r.URL.Path, "/assets/file"):
		if err := h.Store.Delete(r.Context(), group, user, r.URL.Query().Get("path")); err != nil {
			writeTopicAssetError(w, err)
			return
		}
		writeTopicJSON(w, map[string]bool{"deleted": true})
	default:
		methodNotAllowed(w, r.Method)
	}
}

func decodeTopicBody(w http.ResponseWriter, r *http.Request, out any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, 16<<10)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(out); err != nil {
		writeJSONError(w, 400, "请求内容无效")
		return false
	}
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		writeJSONError(w, 400, "请求内容无效")
		return false
	}
	return true
}
func writeTopicJSON(w http.ResponseWriter, value any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(value)
}
func writeTopicAssetError(w http.ResponseWriter, err error) {
	status := http.StatusInternalServerError
	detail := "暂时无法访问主题资产，请重试"
	switch {
	case errors.Is(err, topicassets.ErrNotFound), errors.Is(err, fs.ErrNotExist):
		status = 404
		detail = topicassets.ErrNotFound.Error()
	case errors.Is(err, topicassets.ErrReadOnly):
		status = 403
		detail = topicassets.ErrReadOnly.Error()
	case errors.Is(err, topicassets.ErrTooLarge):
		status = 413
		detail = topicassets.ErrTooLarge.Error()
	case errors.Is(err, topicassets.ErrSandboxOnly):
		status = 400
		detail = topicassets.ErrSandboxOnly.Error()
	case errors.Is(err, topicassets.ErrNoTopic):
		status = 400
		detail = topicassets.ErrNoTopic.Error()
	case errors.Is(err, topicassets.ErrMessageTooLong):
		status = 400
		detail = topicassets.ErrMessageTooLong.Error()
	case errors.Is(err, topicassets.ErrNotEmpty):
		status = 409
		detail = topicassets.ErrNotEmpty.Error()
	case errors.Is(err, topicassets.ErrInvalidPath), errors.Is(err, workspace.ErrSymlink), errors.Is(err, workspace.ErrOutsideRoot), errors.Is(err, workspace.ErrNotRegular), errors.Is(err, workspace.ErrNotDirectory):
		status = 400
		detail = topicassets.ErrInvalidPath.Error()
	}
	writeJSONError(w, status, detail)
}

func (h *TopicAssetHandlers) read(w http.ResponseWriter, r *http.Request, group, user string) {
	file, entry, err := h.Store.Open(r.Context(), group, user, r.URL.Query().Get("path"))
	if err != nil {
		writeTopicAssetError(w, err)
		return
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		writeTopicAssetError(w, err)
		return
	}
	contentType := mime.TypeByExtension(path.Ext(entry.Path))
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	disposition := "inline"
	if r.URL.Query().Get("download") == "true" {
		disposition = "attachment"
	}
	// Uploaded HTML/SVG must never execute with the application's origin.
	w.Header().Set("Content-Security-Policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Content-Disposition", mime.FormatMediaType(disposition, map[string]string{"filename": path.Base(entry.Path)}))
	http.ServeContent(w, r, path.Base(entry.Path), info.ModTime(), file)
}

func (h *TopicAssetHandlers) upload(w http.ResponseWriter, r *http.Request, group, user string, session *string) {
	name := r.URL.Query().Get("path")
	message := ""
	messageSeen := false
	if err := topicassets.ValidatePath(name); err != nil {
		writeTopicAssetError(w, err)
		return
	}
	// Spool before taking the topic DB lock, so slow clients never hold it.
	r.Body = http.MaxBytesReader(w, r.Body, topicassets.MaxFileSize+(1<<20))
	multipart, err := r.MultipartReader()
	if err != nil {
		writeJSONError(w, 400, "请选择一个文件")
		return
	}
	var spool *os.File
	defer func() {
		if spool != nil {
			spool.Close()
			os.Remove(spool.Name())
		}
	}()
	for {
		part, nextErr := multipart.NextRawPart()
		if nextErr == io.EOF {
			break
		}
		if nextErr != nil {
			writeJSONError(w, 400, "上传内容无效")
			return
		}
		if part.FormName() == "message" && part.FileName() == "" {
			if messageSeen {
				writeJSONError(w, 400, "提交说明不能重复")
				return
			}
			messageSeen = true
			var value bytes.Buffer
			_, _, err = copyMultipartPart(&value, part, topicassets.MaxMessageLength*12, topicassets.MaxMessageLength*4)
			if err != nil {
				writeTopicAssetError(w, topicassets.ErrMessageTooLong)
				return
			}
			message = value.String()
			if err = topicassets.ValidateMessage(message); err != nil {
				writeTopicAssetError(w, err)
				return
			}
			continue
		}
		if part.FormName() != "file" || part.FileName() == "" || spool != nil {
			writeJSONError(w, 400, "每次请选择一个文件")
			return
		}
		spool, err = os.CreateTemp("", "blade-topic-upload-*")
		if err != nil {
			writeTopicAssetError(w, err)
			return
		}
		_, _, err = copyMultipartPart(spool, part, topicassets.MaxFileSize, topicassets.MaxFileSize)
		if errors.Is(err, errMultipartRawLimit) || errors.Is(err, errMultipartBodyLimit) {
			abortUploadRequest(r)
			writeTopicAssetError(w, topicassets.ErrTooLarge)
			return
		}
		if err != nil {
			writeTopicAssetError(w, err)
			return
		}
	}
	if spool == nil {
		writeJSONError(w, 400, "请选择一个文件")
		return
	}
	if _, err = spool.Seek(0, io.SeekStart); err != nil {
		writeTopicAssetError(w, err)
		return
	}
	entry, err := h.Store.Put(r.Context(), group, user, name, message, session, spool)
	if err != nil {
		writeTopicAssetError(w, err)
		return
	}
	writeTopicJSON(w, map[string]any{"file": entry})
}

func (h *TopicAssetHandlers) submit(w http.ResponseWriter, r *http.Request, group, user string, session *string, source, target, message string) {
	if h.CheckWorkspaceVersion != nil {
		if err := h.CheckWorkspaceVersion(r.Context(), *session); err != nil {
			writeWorkspaceError(w, err, false)
			return
		}
	}
	resolver := h.SessionFiles
	// Exact ownership was checked above. Use the session files API's existing
	// authoritative runtime/Blade OS mapping, never an assumed host pathname.
	file, info, err := resolver.OpenRegularStrict(r.Context(), user, *session, source)
	if err != nil {
		writeTopicAssetError(w, err)
		return
	}
	defer file.Close()
	if info.Size() > topicassets.MaxFileSize {
		writeTopicAssetError(w, topicassets.ErrTooLarge)
		return
	}
	entry, err := h.Store.Put(r.Context(), group, user, target, message, session, file)
	if err != nil {
		writeTopicAssetError(w, err)
		return
	}
	writeTopicJSON(w, map[string]any{"file": entry})
}
