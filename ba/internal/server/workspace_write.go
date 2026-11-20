package server

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"mime/quotedprintable"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/workspace"
)

// WorkspaceWriteHandlers contains the six mutating workspace endpoints from
// sessions_files.py. Routes are intentionally left to the cut-over issue.
type WorkspaceWriteHandlers struct {
	Resolver              workspace.Resolver
	Auth                  *auth.Client
	Database              *sql.DB
	CheckWorkspaceVersion WorkspaceVersionChecker
	DaemonSession         func(context.Context, string, string) (DaemonFileDelegate, bool, error)
}

type uploadPart struct {
	Filename  string
	Size      int64
	Path      string
	spool     *uploadSpool
	Oversized bool
}

type uploadFileResult struct {
	Index int    `json:"index"`
	Path  string `json:"path,omitempty"`
	Error string `json:"error,omitempty"`
}

type uploadSpool struct {
	dir  string
	once sync.Once
}

func (s *uploadSpool) cleanup() {
	if s == nil {
		return
	}
	s.once.Do(func() {
		_ = os.RemoveAll(s.dir)
	})
}

func (p *uploadPart) Open() (*os.File, error) {
	if p == nil || p.Path == "" || p.Oversized {
		return nil, os.ErrInvalid
	}
	return os.Open(p.Path)
}

func (p *uploadPart) closeAndRemove() {
	if p == nil {
		return
	}
	if p.spool != nil {
		p.spool.cleanup()
	}
	p.Path = ""
}

const (
	maxUploadMultipartField       = 16 << 20
	maxUploadMultipartFiles       = 10_000
	maxUploadMultipartBytes int64 = 2 << 30
	// maxUploadPerFile is the single per-file limit for workspace uploads. It
	// applies to local and daemon-backed sessions alike: the daemon path streams
	// the body in chunks, so a smaller daemon-only limit is not a transport
	// constraint and only produced an unexplained 413.
	maxUploadPerFile int64 = 1024 << 20
)

var (
	errUploadMultipartLimit = errors.New("upload multipart limits exceeded")
	errUploadFileTooLarge   = errors.New("uploaded file exceeds its size limit")
	errMultipartRawLimit    = errors.New("multipart raw part exceeds its limit")
	errMultipartBodyLimit   = errors.New("multipart decoded part exceeds its limit")
)

const maxInt64 = int64(^uint64(0) >> 1)

// humanBytes renders a byte limit the way the upload error message needs it.
func humanBytes(n int64) string {
	const unit = 1024
	if n < unit {
		return fmt.Sprintf("%d B", n)
	}
	value := float64(n)
	for _, suffix := range []string{"KiB", "MiB", "GiB"} {
		value /= unit
		if value < unit {
			if value == float64(int64(value)) {
				return fmt.Sprintf("%d %s", int64(value), suffix)
			}
			return fmt.Sprintf("%.1f %s", value, suffix)
		}
	}
	return fmt.Sprintf("%d B", n)
}

type multipartCountingReader struct {
	source io.Reader
	read   int64
}

func (r *multipartCountingReader) Read(p []byte) (int, error) {
	n, err := r.source.Read(p)
	r.read += int64(n)
	return n, err
}

// copyMultipartPart preserves net/http's quoted-printable behavior while
// applying limits to both raw wire bytes and decoded bytes. NextRawPart is
// required for the former; the explicit decoder restores the latter.
func copyMultipartPart(dst io.Writer, part *multipart.Part, rawLimit, decodedLimit int64) (rawBytes, decodedBytes int64, err error) {
	rawSource := io.Reader(part)
	if rawLimit >= 0 {
		rawSource = io.LimitReader(part, limitPlusOne(rawLimit))
	}
	raw := &multipartCountingReader{source: rawSource}
	var body io.Reader = raw
	if strings.EqualFold(part.Header.Get("Content-Transfer-Encoding"), "quoted-printable") {
		body = quotedprintable.NewReader(raw)
	}
	if decodedLimit >= 0 {
		captureLimit := decodedLimit
		if captureLimit < maxInt64 {
			captureLimit++
		}
		body = io.LimitReader(body, captureLimit)
	}
	decodedBytes, err = io.Copy(dst, body)
	rawBytes = raw.read
	if rawLimit >= 0 && rawBytes > rawLimit {
		return rawBytes, decodedBytes, errMultipartRawLimit
	}
	if err != nil {
		return rawBytes, decodedBytes, err
	}
	if decodedLimit >= 0 && decodedBytes > decodedLimit {
		return rawBytes, decodedBytes, errMultipartBodyLimit
	}
	return rawBytes, decodedBytes, nil
}

func limitPlusOne(limit int64) int64 {
	if limit < 0 || limit == maxInt64 {
		return limit
	}
	return limit + 1
}

func multipartRemainingLimit(perFile, aggregate, total int64) int64 {
	if perFile < 0 {
		perFile = 0
	}
	if aggregate < 0 {
		return perFile
	}
	remaining := aggregate - total
	if remaining < 0 {
		return 0
	}
	if remaining < perFile {
		return remaining
	}
	return perFile
}

func abortUploadRequest(r *http.Request) {
	if r == nil {
		return
	}
	// multipart.Part.Close drains the remaining part, which is exactly what an
	// oversized/slow request must avoid. Closing the request body hands control
	// back to net/http without waiting for the multipart boundary and prevents
	// the connection from being reused with an unread body.
	if r.Body != nil {
		_ = r.Body.Close()
	}
	r.Close = true
}

func readUploadMultipart(r *http.Request, maxPerFile int64) ([]*uploadPart, []string, bool, error) {
	return readUploadMultipartWithLimits(
		r,
		maxPerFile,
		maxUploadMultipartFiles,
		maxUploadMultipartBytes,
	)
}

func readUploadMultipartWithLimits(
	r *http.Request,
	maxPerFile int64,
	maxFiles int,
	maxBytes int64,
) ([]*uploadPart, []string, bool, error) {
	return readUploadMultipartWithLimitsInDir(r, maxPerFile, maxFiles, maxBytes, "")
}

func readUploadMultipartWithLimitsInDir(
	r *http.Request,
	maxPerFile int64,
	maxFiles int,
	maxBytes int64,
	tempDir string,
) ([]*uploadPart, []string, bool, error) {
	if maxPerFile < 0 {
		maxPerFile = 0
	}
	reader, err := r.MultipartReader()
	if err != nil {
		return nil, nil, false, err
	}
	spoolDir, err := os.MkdirTemp(tempDir, "blade-upload-request-*")
	if err != nil {
		return nil, nil, false, err
	}
	spool := &uploadSpool{dir: spoolDir}
	parts := make([]*uploadPart, 0, 4)
	fileCount := 0
	var totalRawBytes int64
	var pathsRaw string
	pathsProvided := false
	keepSpool := false
	defer func() {
		if !keepSpool {
			spool.cleanup()
		}
	}()
	cleanup := spool.cleanup
	for {
		part, nextErr := reader.NextRawPart()
		if errors.Is(nextErr, io.EOF) {
			break
		}
		if nextErr != nil {
			cleanup()
			return nil, nil, false, nextErr
		}
		field := part.FormName()
		switch field {
		case "paths":
			var value bytes.Buffer
			_, _, readErr := copyMultipartPart(&value, part, maxUploadMultipartField, maxUploadMultipartField)
			if readErr != nil {
				abortUploadRequest(r)
				cleanup()
				if errors.Is(readErr, errMultipartRawLimit) || errors.Is(readErr, errMultipartBodyLimit) {
					return nil, nil, false, errors.New("paths field too large")
				}
				return nil, nil, false, errors.New("invalid paths field")
			}
			if !pathsProvided {
				pathsRaw = value.String()
				pathsProvided = true
			}
		case "files":
			if maxFiles >= 0 && fileCount >= maxFiles {
				abortUploadRequest(r)
				cleanup()
				return nil, nil, false, errUploadMultipartLimit
			}
			rawLimit := multipartRemainingLimit(maxPerFile, maxBytes, totalRawBytes)
			decodedLimit := maxPerFile
			file, createErr := os.CreateTemp(spoolDir, "part-*")
			if createErr != nil {
				cleanup()
				return nil, nil, false, createErr
			}
			rawWritten, decodedWritten, copyErr := copyMultipartPart(file, part, rawLimit, decodedLimit)
			fileName := part.FileName()
			filePath := file.Name()
			if copyErr != nil {
				_ = file.Close()
				abortUploadRequest(r)
				cleanup()
				if errors.Is(copyErr, errMultipartRawLimit) {
					if maxBytes >= 0 && rawLimit < maxPerFile {
						return nil, nil, false, errUploadMultipartLimit
					}
					return nil, nil, false, errUploadFileTooLarge
				}
				if errors.Is(copyErr, errMultipartBodyLimit) {
					return nil, nil, false, errUploadFileTooLarge
				}
				return nil, nil, false, copyErr
			}
			closeErr := file.Close()
			if closeErr != nil {
				abortUploadRequest(r)
				cleanup()
				return nil, nil, false, closeErr
			}
			totalRawBytes += rawWritten
			fileCount++
			parts = append(parts, &uploadPart{Filename: fileName, Size: decodedWritten, Path: filePath, spool: spool})
		default:
			_, _, drainErr := copyMultipartPart(io.Discard, part, maxUploadMultipartField, maxUploadMultipartField)
			if drainErr != nil {
				abortUploadRequest(r)
				cleanup()
				if errors.Is(drainErr, errMultipartRawLimit) || errors.Is(drainErr, errMultipartBodyLimit) {
					return nil, nil, false, errors.New("multipart field too large")
				}
				return nil, nil, false, drainErr
			}
		}
	}
	var paths []string
	if pathsProvided {
		if err := json.Unmarshal([]byte(pathsRaw), &paths); err != nil {
			cleanup()
			return nil, nil, false, err
		}
	}
	keepSpool = len(parts) != 0
	return parts, paths, pathsProvided, nil
}

func NewWorkspaceWriteHandlers(options WorkspaceFileOptions) *WorkspaceWriteHandlers {
	resolver := workspace.NewResolver(options.Root)
	resolver.SessionWorkspace = options.SessionWorkspace
	resolver.TrustedSessionWorkspace = options.TrustedSessionWorkspace
	resolver.OwnedTrustedSessionWorkspace = options.OwnedTrustedSessionWorkspace
	resolver.UserHome = options.UserHome
	resolver.TrustedUserHome = options.TrustedUserHome
	resolver.SyncResourceIndex = options.SyncResourceIndex
	resolver.AllowUserHome = func(ctx context.Context) bool {
		owner, ownerOK := auth.SessionOwnerFromContext(ctx)
		userID, userOK := auth.UserIDFromContext(ctx)
		return ownerOK && userOK && owner == userID
	}
	return &WorkspaceWriteHandlers{
		Resolver:              resolver,
		Auth:                  options.Auth,
		Database:              options.Database,
		CheckWorkspaceVersion: options.CheckWorkspaceVersion,
		DaemonSession:         options.DaemonSession,
	}
}

func (h *WorkspaceWriteHandlers) daemonMutation(ctx context.Context, sessionID string) (DaemonMutationDelegate, bool, error) {
	delegate, daemon, err := resolveDaemonDelegate(ctx, sessionID, h.DaemonSession)
	if err != nil {
		return nil, false, err
	}
	if !daemon {
		return nil, false, nil
	}
	mutation, ok := delegate.(DaemonMutationDelegate)
	if !ok {
		return nil, true, ErrDaemonMutationUnavailable
	}
	return mutation, true, nil
}

func (h *WorkspaceWriteHandlers) protect(next http.Handler, queryToken bool) http.Handler {
	if h.Auth == nil || h.Database == nil {
		return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			writeWorkspaceError(w, ErrAuthDependenciesUnavailable, false)
		})
	}
	next = workspaceVersionGuard(h.CheckWorkspaceVersion, h.DaemonSession, next)
	if queryToken {
		return auth.RequireOwnedSessionWithQueryToken(h.Auth, h.Database, next)
	}
	return auth.RequireOwnedSession(h.Auth, h.Database, next)
}
func (h *WorkspaceWriteHandlers) WriteFileHandler() http.Handler {
	return h.protect(http.HandlerFunc(h.writeFile), true)
}
func (h *WorkspaceWriteHandlers) DeleteHandler() http.Handler {
	return h.protect(http.HandlerFunc(h.delete), false)
}
func (h *WorkspaceWriteHandlers) RenameHandler() http.Handler {
	return h.protect(http.HandlerFunc(h.rename), false)
}
func (h *WorkspaceWriteHandlers) CopyHandler() http.Handler {
	return h.protect(http.HandlerFunc(h.copy), false)
}
func (h *WorkspaceWriteHandlers) ShareHandler() http.Handler {
	return h.protect(http.HandlerFunc(h.share), true)
}
func (h *WorkspaceWriteHandlers) UploadHandler() http.Handler {
	return h.protect(http.HandlerFunc(h.upload), true)
}

func writePath(r *http.Request, key string) (string, string) {
	sessionID, path := routeValues(r, key)
	if key == "file_path" && r.Method == http.MethodPost {
		for _, suffix := range []string{"/rename", "/copy"} {
			if strings.HasSuffix(path, suffix) {
				path = strings.TrimSuffix(path, suffix)
				break
			}
		}
	}
	return sessionID, path
}

func normalizeUploadPath(raw string) (string, bool) {
	normalized := strings.TrimSpace(raw)
	if normalized == "" || strings.IndexByte(normalized, 0) >= 0 || strings.HasPrefix(normalized, "/") || isWindowsAbsoluteUploadPath(normalized) {
		return "", false
	}
	parts := make([]string, 0, 4)
	for _, part := range strings.Split(normalized, "/") {
		switch part {
		case "", ".":
			continue
		case "..":
			return "", false
		default:
			parts = append(parts, part)
		}
	}
	if len(parts) == 0 {
		return "", false
	}
	return filepath.ToSlash(filepath.Join(parts...)), true
}

func normalizeUploadRelativePath(raw string) (string, bool) {
	return normalizeUploadPath(strings.ReplaceAll(raw, `\`, "/"))
}

func normalizeUploadFilename(raw string) (string, bool) {
	if raw == "" || strings.IndexByte(raw, 0) >= 0 {
		return "", false
	}
	name := filepath.Base(raw)
	if name == "." && raw != "." {
		name = filepath.Base(filepath.Clean(raw))
	}
	if name == "" || name == "." || name == ".." {
		return "", false
	}
	if filepath.Separator == '\\' {
		if strings.ContainsAny(name, `/\\`) {
			return "", false
		}
	} else if strings.ContainsRune(name, filepath.Separator) {
		return "", false
	}
	return filepath.ToSlash(name), true
}

func isWindowsAbsoluteUploadPath(path string) bool {
	return len(path) >= 3 && ((path[0] >= 'A' && path[0] <= 'Z') || (path[0] >= 'a' && path[0] <= 'z')) && path[1] == ':' && path[2] == '/'
}

func uploadRelativeName(header *uploadPart, uploadPaths []string, index int) (string, bool) {
	raw := header.Filename
	if index >= 0 && index < len(uploadPaths) && uploadPaths[index] != "" {
		raw = uploadPaths[index]
		normalized, ok := normalizeUploadRelativePath(raw)
		return normalized, ok
	}
	// Multipart filenames follow the host platform's basename semantics. In
	// particular, a backslash is an ordinary Unix filename character; only a
	// Windows server interprets it as a path separator. Do not trim this value.
	return normalizeUploadFilename(raw)
}

func uploadFailureName(header *uploadPart, uploadPaths []string, index int) string {
	if index >= 0 && index < len(uploadPaths) && uploadPaths[index] != "" {
		return uploadPaths[index]
	}
	if header.Filename != "" {
		return header.Filename
	}
	return "unknown"
}

var uploadFilenameIndexPattern = regexp.MustCompile(`^(.+?)_([0-9]+)$`)

func splitUploadFilename(name string) (string, string) {
	return workspace.SplitFilename(name)
}

func uploadCandidate(name string, exists func(string) (bool, error)) (string, bool, error) {
	name = filepath.Clean(filepath.FromSlash(name))
	occupied, err := exists(name)
	if err != nil {
		return "", false, err
	}
	if !occupied {
		return name, true, nil
	}
	dir := filepath.Dir(name)
	base := filepath.Base(name)
	stem, suffix := splitUploadFilename(base)
	start := 1
	if match := uploadFilenameIndexPattern.FindStringSubmatch(stem); match != nil {
		maxInt := int(^uint(0) >> 1)
		if index, err := strconv.Atoi(match[2]); err == nil && index < maxInt {
			stem = match[1]
			start = index + 1
		}
	}
	for attempt := 0; attempt < 10_000; attempt++ {
		index := start + attempt
		candidate := filepath.Join(dir, stem+"_"+strconv.Itoa(index)+suffix)
		occupied, err := exists(candidate)
		if err != nil {
			return "", false, err
		}
		if !occupied {
			return candidate, true, nil
		}
	}
	return "", false, nil
}

func uploadTargetPath(directory, relative string) string {
	if directory == "" || directory == "." {
		return filepath.ToSlash(filepath.Clean(filepath.FromSlash(relative)))
	}
	return filepath.ToSlash(filepath.Join(filepath.FromSlash(directory), filepath.FromSlash(relative)))
}

func (h *WorkspaceWriteHandlers) createLocalUpload(
	r *http.Request,
	sessionID, baseName string,
	spool *os.File,
) (string, bool, error) {
	userID := authenticatedUserID(r.Context())
	selected, renamed, err := createUniqueWorkspaceFile(r.Context(), h.Resolver, userID, sessionID, baseName, spool)
	if err == nil {
		_ = h.Resolver.SetFileTagsForUser(r.Context(), userID, sessionID, selected, []string{"用户上传"})
	}
	return selected, renamed, err
}

// createUniqueWorkspaceFile 共享下载和上传的重名策略，最终发布仍由工作区排他创建保证。
func createUniqueWorkspaceFile(ctx context.Context, resolver workspace.Resolver, userID, sessionID, baseName string, spool *os.File) (string, bool, error) {
	exists := func(candidate string) (bool, error) {
		return resolver.EntryExists(ctx, userID, sessionID, candidate)
	}
	candidate := baseName
	for attempt := 0; attempt <= 10_000; attempt++ {
		selected, found, err := uploadCandidate(candidate, exists)
		if err != nil {
			return "", false, err
		}
		if !found {
			return "", false, workspace.ErrTooManyConflictingFiles
		}
		if _, err := spool.Seek(0, io.SeekStart); err != nil {
			return "", false, err
		}
		err = resolver.CreateFileReader(ctx, userID, sessionID, selected, spool)
		if err == nil {
			return filepath.ToSlash(selected), selected != baseName, nil
		}
		if !errors.Is(err, os.ErrExist) {
			return "", false, err
		}
		candidate = selected
	}
	return "", false, workspace.ErrTooManyConflictingFiles
}

func (h *WorkspaceWriteHandlers) writeFile(w http.ResponseWriter, r *http.Request) {
	sid, path := writePath(r, "file_path")
	var body map[string]json.RawMessage
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeDetailError(w, 400, "Invalid request body")
		return
	}
	if body == nil {
		writeDetailError(w, 400, "Invalid request body")
		return
	}
	content := ""
	if raw, provided := body["content"]; provided {
		var value any
		if err := json.Unmarshal(raw, &value); err != nil {
			writeDetailError(w, 422, "Invalid content")
			return
		}
		var ok bool
		content, ok = value.(string)
		if !ok {
			writeDetailError(w, 422, "Invalid content")
			return
		}
	}
	delegate, daemon, err := h.daemonMutation(r.Context(), sid)
	if err != nil {
		writeWorkspaceError(w, err, false)
		return
	}
	if daemon {
		if err := delegate.WriteFile(r.Context(), path, strings.NewReader(content)); err != nil {
			writeWorkspaceError(w, err, false)
			return
		}
		writeJSON(w, 200, map[string]bool{"success": true})
		return
	}
	err = h.Resolver.WriteFile(r.Context(), authenticatedUserID(r.Context()), sid, path, []byte(content))
	if err != nil {
		writeWorkspaceError(w, err, false)
		return
	}
	writeJSON(w, 200, map[string]bool{"success": true})
}
func (h *WorkspaceWriteHandlers) delete(w http.ResponseWriter, r *http.Request) {
	sid, path := writePath(r, "file_path")
	if path == "." || path == "" {
		writeDetailError(w, 400, "Cannot operate on workspace root")
		return
	}
	delegate, daemon, err := h.daemonMutation(r.Context(), sid)
	if err != nil {
		writeWorkspaceError(w, err, false)
		return
	}
	if daemon {
		if err := delegate.RemovePath(r.Context(), path); err != nil {
			writeWorkspaceError(w, err, false)
			return
		}
		writeJSON(w, 200, map[string]bool{"deleted": true})
		return
	}
	err = h.Resolver.Delete(r.Context(), authenticatedUserID(r.Context()), sid, path)
	if err != nil {
		writeWorkspaceError(w, err, false)
		return
	}
	writeJSON(w, 200, map[string]bool{"deleted": true})
}
func (h *WorkspaceWriteHandlers) rename(w http.ResponseWriter, r *http.Request) {
	sid, path := writePath(r, "file_path")
	var b struct {
		NewName string `json:"new_name"`
	}
	if json.NewDecoder(r.Body).Decode(&b) != nil {
		writeDetailError(w, 400, "Invalid request body")
		return
	}
	delegate, daemon, err := h.daemonMutation(r.Context(), sid)
	if err != nil {
		writeWorkspaceError(w, err, false)
		return
	}
	if daemon {
		name, delegateErr := delegate.RenamePath(r.Context(), path, b.NewName)
		if delegateErr != nil {
			if errors.Is(delegateErr, os.ErrExist) {
				writeDetailError(w, 409, "Target already exists")
			} else {
				writeWorkspaceError(w, delegateErr, false)
			}
			return
		}
		writeJSON(w, 200, map[string]string{"path": name})
		return
	}
	name, err := h.Resolver.Rename(r.Context(), authenticatedUserID(r.Context()), sid, path, b.NewName)
	if err != nil {
		if errors.Is(err, os.ErrExist) {
			writeDetailError(w, 409, "Target already exists")
		} else {
			writeWorkspaceError(w, err, false)
		}
		return
	}
	writeJSON(w, 200, map[string]string{"path": name})
}
func (h *WorkspaceWriteHandlers) copy(w http.ResponseWriter, r *http.Request) {
	sid, path := writePath(r, "file_path")
	delegate, daemon, err := h.daemonMutation(r.Context(), sid)
	if err != nil {
		writeWorkspaceError(w, err, false)
		return
	}
	if daemon {
		name, delegateErr := delegate.CopyPath(r.Context(), path)
		if delegateErr != nil {
			writeWorkspaceError(w, delegateErr, false)
			return
		}
		writeJSON(w, 200, map[string]string{"path": name})
		return
	}
	name, err := h.Resolver.Copy(r.Context(), authenticatedUserID(r.Context()), sid, path)
	if err != nil {
		writeWorkspaceError(w, err, false)
		return
	}
	writeJSON(w, 200, map[string]string{"path": name})
}
func (h *WorkspaceWriteHandlers) share(w http.ResponseWriter, r *http.Request) {
	sid, _ := writePath(r, "file_path")
	var b struct {
		SourcePath  string `json:"source_path"`
		LinkName    string `json:"link_name"`
		ShareFolder string `json:"share_folder"`
	}
	if json.NewDecoder(r.Body).Decode(&b) != nil {
		writeDetailError(w, 400, "Invalid request body")
		return
	}
	delegate, daemon, err := h.daemonMutation(r.Context(), sid)
	if err != nil {
		writeWorkspaceError(w, err, false)
		return
	}
	if daemon {
		p, target, delegateErr := delegate.SharePath(r.Context(), b.SourcePath, b.LinkName, b.ShareFolder)
		if delegateErr != nil {
			writeWorkspaceError(w, delegateErr, false)
			return
		}
		writeJSON(w, 200, map[string]string{"path": p, "target": target})
		return
	}
	p, t, err := h.Resolver.Share(r.Context(), authenticatedUserID(r.Context()), sid, b.SourcePath, b.LinkName, b.ShareFolder)
	if err != nil {
		writeWorkspaceError(w, err, false)
		return
	}
	writeJSON(w, 200, map[string]string{"path": p, "target": t})
}
func (h *WorkspaceWriteHandlers) upload(w http.ResponseWriter, r *http.Request) {
	sid, path := writePath(r, "workspace_path")
	delegate, daemon, err := h.daemonMutation(r.Context(), sid)
	if err != nil {
		writeWorkspaceError(w, err, false)
		return
	}
	files, uploadPaths, pathsProvided, err := readUploadMultipart(r, maxUploadPerFile)
	if err != nil {
		if errors.Is(err, errUploadMultipartLimit) || errors.Is(err, errUploadFileTooLarge) {
			writeDetailError(w, http.StatusRequestEntityTooLarge,
				fmt.Sprintf("Upload exceeds request limits: at most %d files, %s per file, and %s in total",
					maxUploadMultipartFiles, humanBytes(maxUploadPerFile), humanBytes(maxUploadMultipartBytes)))
			return
		}
		var storageErr *os.PathError
		if errors.As(err, &storageErr) {
			writeDetailError(w, http.StatusInternalServerError, "暂存上传文件失败")
			return
		}
		writeDetailError(w, 400, "Invalid upload")
		return
	}
	defer func() {
		for _, file := range files {
			file.closeAndRemove()
		}
	}()
	if pathsProvided && len(uploadPaths) != len(files) {
		writeDetailError(w, 400, "Invalid paths payload")
		return
	}
	if len(files) == 0 {
		writeDetailError(w, 400, "No files uploaded")
		return
	}
	if daemon {
		h.uploadToDaemon(w, r, delegate, path, files, uploadPaths)
		return
	}
	if err := h.Resolver.EnsureDirectory(
		r.Context(), authenticatedUserID(r.Context()), sid, path,
	); err != nil {
		if errors.Is(err, workspace.ErrNotDirectory) {
			writeDetailError(w, http.StatusBadRequest, "Upload path is not a directory")
		} else {
			writeWorkspaceError(w, err, false)
		}
		return
	}
	uploaded := []string{}
	failed := []string{}
	results := make([]uploadFileResult, 0, len(files))
	hasOversized := false
	for i, fh := range files {
		name, nameOK := uploadRelativeName(fh, uploadPaths, i)
		if !nameOK {
			failed = append(failed, uploadFailureName(fh, uploadPaths, i))
			results = append(results, uploadFileResult{Index: i, Error: "invalid_path"})
			continue
		}
		if fh.Oversized {
			hasOversized = true
			failed = append(failed, name)
			results = append(results, uploadFileResult{Index: i, Error: "too_large"})
			continue
		}
		f, e := fh.Open()
		if e != nil {
			failed = append(failed, name)
			results = append(results, uploadFileResult{Index: i, Error: "read_failed"})
			continue
		}
		candidate := uploadTargetPath(path, name)
		selected, deduplicated, createErr := h.createLocalUpload(r, sid, candidate, f)
		_ = f.Close()
		if createErr != nil {
			if errors.Is(createErr, workspace.ErrTooManyConflictingFiles) {
				writeWorkspaceError(w, createErr, false)
				return
			}
			failed = append(failed, name)
			results = append(results, uploadFileResult{Index: i, Error: "write_failed"})
		} else {
			responsePath := name
			if deduplicated {
				responsePath = selected
			}
			responsePath = filepath.ToSlash(responsePath)
			uploaded = append(uploaded, responsePath)
			results = append(results, uploadFileResult{Index: i, Path: responsePath})
		}
	}
	status := 200
	if hasOversized {
		status = 413
	}
	writeJSON(w, status, map[string]any{"uploaded": uploaded, "failed": failed, "results": results})
}

func (h *WorkspaceWriteHandlers) uploadToDaemon(w http.ResponseWriter, r *http.Request, delegate DaemonMutationDelegate, path string, files []*uploadPart, uploadPaths []string) {
	failed := make([]string, 0)
	uploaded := make([]string, 0)
	results := make([]uploadFileResult, 0, len(files))
	hasOversized := false
	for i, header := range files {
		name, ok := uploadRelativeName(header, uploadPaths, i)
		if !ok || name == "" || name == "." || name == ".." {
			failed = append(failed, uploadFailureName(header, uploadPaths, i))
			results = append(results, uploadFileResult{Index: i, Error: "invalid_path"})
			continue
		}
		if header.Oversized || header.Size > maxUploadPerFile {
			hasOversized = true
			failed = append(failed, name)
			results = append(results, uploadFileResult{Index: i, Error: "too_large"})
			continue
		}
		file, err := header.Open()
		if err != nil {
			failed = append(failed, name)
			results = append(results, uploadFileResult{Index: i, Error: "read_failed"})
			continue
		}
		result, uploadErr := delegate.Upload(r.Context(), path, []DaemonUpload{{
			Filename:     header.Filename,
			RelativePath: name,
			Content:      file,
		}})
		_ = file.Close()
		if uploadErr != nil {
			failed = append(failed, name)
			results = append(results, uploadFileResult{Index: i, Error: "upload_failed"})
			continue
		}
		failed = append(failed, result.Failed...)
		if result.Oversize || len(result.Failed) > 0 || len(result.Uploaded) == 0 {
			if len(result.Failed) == 0 {
				failed = append(failed, name)
			}
			errorCode := "upload_failed"
			if result.Oversize {
				errorCode = "too_large"
			}
			results = append(results, uploadFileResult{Index: i, Error: errorCode})
		} else {
			uploaded = append(uploaded, result.Uploaded...)
			results = append(results, uploadFileResult{Index: i, Path: result.Uploaded[0]})
		}
		if result.Oversize {
			hasOversized = true
		}
	}
	status := http.StatusOK
	if hasOversized {
		status = http.StatusRequestEntityTooLarge
	}
	writeJSON(w, status, map[string]any{"uploaded": uploaded, "failed": failed, "results": results})
}
