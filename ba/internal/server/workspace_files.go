package server

// This file contains the not-yet-routed handlers for issue #2222.  Keeping
// registration separate from implementation is intentional: the cutover
// issue owns the route table and can atomically switch each method from
// Python to Go.

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/host/workspace"
	"github.com/blade-hq/blade-agent/ba/internal/sessioncap"
)

// WorkspaceFileHandlers exposes one handler per Python endpoint.  The
// methods do not register routes themselves; callers can attach them to a
// Go 1.22 ServeMux pattern (or compose them with the migration router).
type WorkspaceFileHandlers struct {
	Resolver              workspace.Resolver
	Auth                  *auth.Client
	Database              *sql.DB
	CheckWorkspaceVersion WorkspaceVersionChecker
	// DaemonSession resolves desktop-backed sessions. The bool distinguishes
	// an ordinary local session from a daemon session whose RPC delegate is
	// unavailable; the latter must never fall through to local disk.
	DaemonSession func(context.Context, string, string) (DaemonFileDelegate, bool, error)
}

var (
	ErrAuthDependenciesUnavailable = errors.New("workspace authorization dependencies are unavailable")
	ErrDaemonLookupUnavailable     = errors.New("daemon workspace classifier is unavailable")
	ErrDaemonDelegateUnavailable   = errors.New("daemon workspace file delegate is unavailable")
	ErrDaemonMutationUnavailable   = errors.New("daemon workspace mutation delegate is unavailable")
	ErrDaemonDownloadUnsupported   = errors.New("daemon workspace directory download is unsupported")
)

// DaemonFileDelegate is the narrow RPC boundary needed by the four read
// endpoints. Implementations should perform path validation and authorization
// in the daemon's own workspace; this server must not inspect a daemon path on
// local disk.
type DaemonFileDelegate interface {
	ListDir(context.Context, string) ([]workspace.ListEntry, error)
	ReadFile(context.Context, string) (DaemonFile, error)
}

type DaemonArchiveDelegate interface {
	ArchivePath(context.Context, string) (archivePath, filename string, err error)
}

// DaemonMutationDelegate is the write-side contract for a desktop-backed
// session. The server passes user-visible paths and streams; the daemon owns
// native path validation, authorization, and the actual filesystem/RPC work.
// A classified daemon session without this capability must fail closed rather
// than falling back to a local path that may not represent the desktop file.
type DaemonMutationDelegate interface {
	WriteFile(context.Context, string, io.Reader) error
	RemovePath(context.Context, string) error
	RenamePath(context.Context, string, string) (string, error)
	CopyPath(context.Context, string) (string, error)
	SharePath(context.Context, string, string, string) (string, string, error)
	Upload(context.Context, string, []DaemonUpload) (DaemonUploadResult, error)
}

type DaemonUpload struct {
	Filename     string
	RelativePath string
	Content      io.Reader
}

type DaemonUploadResult struct {
	Uploaded []string
	Failed   []string
	Oversize bool
}

type DaemonFile struct {
	Name        string
	Content     []byte
	ContentType string
}

// WorkspaceFileOptions keeps construction explicit and testable.  Root is
// the host path corresponding to the configured workspace.  SessionWorkspace
// may be used by deployments where a project/daemon has an authoritative
// runtime path different from <Root>/<session>/workspace.
type WorkspaceFileOptions struct {
	Root                         string
	SessionWorkspace             func(context.Context, string) (string, error)
	TrustedSessionWorkspace      func(context.Context, string) (*workspace.PinnedRoot, error)
	OwnedTrustedSessionWorkspace func(context.Context, string) (*workspace.PinnedRoot, error)
	UserHome                     func(context.Context, string, string) (string, error)
	TrustedUserHome              func(context.Context, string, string) (*workspace.PinnedRoot, error)
	// CheckWorkspaceVersion runs after the session ACL and before any file
	// operation so an older server never interprets a newer layout.
	CheckWorkspaceVersion WorkspaceVersionChecker
	DaemonSession         func(context.Context, string, string) (DaemonFileDelegate, bool, error)
	SyncResourceIndex     func(context.Context, string, []string)
	Auth                  *auth.Client
	Database              *sql.DB
}

func NewWorkspaceFileHandlers(options WorkspaceFileOptions) *WorkspaceFileHandlers {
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
	return &WorkspaceFileHandlers{
		Resolver:              resolver,
		Auth:                  options.Auth,
		Database:              options.Database,
		CheckWorkspaceVersion: options.CheckWorkspaceVersion,
		DaemonSession:         options.DaemonSession,
	}
}

// ListDirHandler serves GET /api/sessions/{session_id}/ls[/{path}].
func (h *WorkspaceFileHandlers) ListDirHandler() http.Handler {
	next := http.HandlerFunc(h.listDir)
	return h.readProtection(next, false)
}

// ReadFileHandler serves GET /api/sessions/{session_id}/files/{path}.
func (h *WorkspaceFileHandlers) ReadFileHandler() http.Handler {
	next := http.HandlerFunc(h.readFile)
	return h.readProtection(next, true)
}

// ServeFileHandler serves GET /api/sessions/{session_id}/serve/{path} and
// preserves the native MIME type for iframe previews.
func (h *WorkspaceFileHandlers) ServeFileHandler() http.Handler {
	next := http.HandlerFunc(h.serveFile)
	return h.readProtection(next, true)
}

// DownloadDirHandler serves GET /api/sessions/{session_id}/download-dir/{path}.
func (h *WorkspaceFileHandlers) DownloadDirHandler() http.Handler {
	next := http.HandlerFunc(h.downloadDir)
	return h.readProtection(next, true)
}

func (h *WorkspaceFileHandlers) readProtection(next http.Handler, queryToken bool) http.Handler {
	if h.Auth == nil || h.Database == nil {
		return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			writeWorkspaceError(w, ErrAuthDependenciesUnavailable, false)
		})
	}
	protected := workspaceVersionGuard(h.CheckWorkspaceVersion, h.DaemonSession, next)
	if queryToken {
		protected = auth.RequireReadableSessionWithQueryToken(h.Auth, h.Database, protected)
	} else {
		protected = auth.RequireReadableSession(h.Auth, h.Database, protected)
	}
	return protected
}

// workspaceVersionGuard is deliberately nested inside the session ACL. A
// version check before authentication would disclose layout metadata for a
// session the caller is not allowed to inspect.
type daemonResolutionContextKey struct{}

type cachedDaemonResolution struct {
	sessionID string
	delegate  DaemonFileDelegate
	daemon    bool
}

func workspaceVersionGuard(
	checker WorkspaceVersionChecker,
	resolver func(context.Context, string, string) (DaemonFileDelegate, bool, error),
	next http.Handler,
) http.Handler {
	if checker == nil {
		return next
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sessionID, _ := routeValues(r, "file_path")
		if sessionID == "" {
			sessionID, _ = routeValues(r, "workspace_path")
		}
		if sessionID == "" {
			sessionID = validSessionID(r.PathValue("session_id"))
		}
		if resolver != nil {
			delegate, daemon, err := resolveDaemonDelegate(r.Context(), sessionID, resolver)
			if err != nil {
				writeWorkspaceError(w, err, false)
				return
			}
			ctx := context.WithValue(r.Context(), daemonResolutionContextKey{}, cachedDaemonResolution{
				sessionID: sessionID,
				delegate:  delegate,
				daemon:    daemon,
			})
			r = r.WithContext(ctx)
			if daemon {
				// BSS owns the workspace, so the local history loader cannot
				// inspect its layout. Reuse this classification in the handler.
				next.ServeHTTP(w, r)
				return
			}
		}
		if err := checker(r.Context(), sessionID); err != nil {
			writeWorkspaceError(w, err, false)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (h *WorkspaceFileHandlers) daemonDelegate(ctx context.Context, sessionID string) (DaemonFileDelegate, bool, error) {
	return resolveDaemonDelegate(ctx, sessionID, h.DaemonSession)
}

func resolveDaemonDelegate(ctx context.Context, sessionID string, resolver func(context.Context, string, string) (DaemonFileDelegate, bool, error)) (DaemonFileDelegate, bool, error) {
	if cached, ok := ctx.Value(daemonResolutionContextKey{}).(cachedDaemonResolution); ok && cached.sessionID == sessionID {
		return cached.delegate, cached.daemon, nil
	}
	if resolver == nil {
		// A nil classifier is the local-only deployment mode.  Keep the
		// ordinary resolver usable in that mode; only a classifier that
		// explicitly identifies a daemon session can require an RPC delegate.
		return nil, false, nil
	}
	userID := authenticatedUserID(ctx)
	if ownerID, ok := auth.SessionOwnerFromContext(ctx); ok {
		// ACL middleware authenticates the viewer, but daemon runtime lookup is
		// keyed by the persisted session owner for shared/project sessions.
		userID = ownerID
	}
	if userID == "" {
		return nil, false, ErrAuthDependenciesUnavailable
	}
	delegate, daemon, err := resolver(ctx, sessionID, userID)
	if err != nil {
		return nil, false, err
	}
	if daemon && delegate == nil {
		return nil, true, ErrDaemonDelegateUnavailable
	}
	return delegate, daemon, nil
}

func authenticatedUserID(ctx context.Context) string {
	userID, _ := auth.UserIDFromContext(ctx)
	return userID
}

func (h *WorkspaceFileHandlers) listDir(w http.ResponseWriter, r *http.Request) {
	sessionID, rawPath := routeValues(r, "workspace_path")
	if rawPath == "" {
		rawPath = "."
	}
	delegate, daemon, err := h.daemonDelegate(r.Context(), sessionID)
	if err != nil {
		writeWorkspaceError(w, err, false)
		return
	}
	if daemon {
		items, err := delegate.ListDir(r.Context(), rawPath)
		if err != nil {
			writeWorkspaceError(w, err, false)
			return
		}
		if items == nil {
			items = []workspace.ListEntry{}
		}
		writeJSON(w, http.StatusOK, items)
		return
	}
	items, err := h.Resolver.ListForUserWithHidden(r.Context(), authenticatedUserID(r.Context()), sessionID, rawPath, r.URL.Query().Get("show_hidden") == "true")
	if err != nil {
		writeWorkspaceError(w, err, false)
		return
	}
	writeJSON(w, http.StatusOK, items)
}

func (h *WorkspaceFileHandlers) readFile(w http.ResponseWriter, r *http.Request) {
	if sessioncap.SessionID(authenticatedUserID(r.Context())) != "" {
		// SVG and binary/native MIME can be active documents on direct navigation.
		// Anonymous downloads must never run with the viewer's account origin.
		w.Header().Set("Content-Security-Policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:")
		w.Header().Set("X-Content-Type-Options", "nosniff")
	}
	sessionID, rawPath := routeValues(r, "file_path")
	if rawPath == "" {
		writeWorkspaceError(w, fs.ErrNotExist, false)
		return
	}
	delegate, daemon, err := h.daemonDelegate(r.Context(), sessionID)
	if err != nil {
		writeWorkspaceError(w, err, false)
		return
	}
	if daemon {
		file, readErr := delegate.ReadFile(r.Context(), rawPath)
		if readErr != nil {
			writeWorkspaceError(w, readErr, false)
			return
		}
		serveDaemonFile(w, r, file, false)
		return
	}
	if err := h.Resolver.ServeFileForUser(r.Context(), authenticatedUserID(r.Context()), sessionID, rawPath, w, r, false); err != nil {
		// ServeFile may have written headers/body for a successful response; all
		// errors happen before that point in the current implementation.
		writeWorkspaceError(w, err, false)
	}
}

func (h *WorkspaceFileHandlers) serveFile(w http.ResponseWriter, r *http.Request) {
	sessionID, rawPath := routeValues(r, "file_path")
	if rawPath == "" {
		writeWorkspaceError(w, fs.ErrNotExist, false)
		return
	}
	delegate, daemon, err := h.daemonDelegate(r.Context(), sessionID)
	if err != nil {
		writeWorkspaceError(w, err, false)
		return
	}
	if daemon {
		file, readErr := delegate.ReadFile(r.Context(), rawPath)
		if readErr != nil {
			writeWorkspaceError(w, readErr, false)
			return
		}
		serveDaemonFile(w, r, file, true)
		return
	}
	if err := h.Resolver.ServeFileForUser(r.Context(), authenticatedUserID(r.Context()), sessionID, rawPath, w, r, true); err != nil {
		writeWorkspaceError(w, err, false)
	}
}

func (h *WorkspaceFileHandlers) downloadDir(w http.ResponseWriter, r *http.Request) {
	sessionID, rawPath := routeValues(r, "workspace_path")
	if rawPath == "" {
		rawPath = "."
	}
	delegate, daemon, err := h.daemonDelegate(r.Context(), sessionID)
	if err != nil {
		writeWorkspaceError(w, err, true)
		return
	}
	if daemon {
		archiver, ok := delegate.(DaemonArchiveDelegate)
		if !ok {
			writeWorkspaceError(w, ErrDaemonDownloadUnsupported, true)
			return
		}
		archivePath, filename, archiveErr := archiver.ArchivePath(r.Context(), rawPath)
		if archiveErr != nil {
			writeWorkspaceError(w, archiveErr, true)
			return
		}
		serveWorkspaceArchive(w, r, archivePath, filename)
		return
	}
	archivePath, filename, err := h.Resolver.ArchiveForUser(r.Context(), authenticatedUserID(r.Context()), sessionID, rawPath)
	if err != nil {
		writeWorkspaceError(w, err, true)
		return
	}
	serveWorkspaceArchive(w, r, archivePath, filename)
}

func serveWorkspaceArchive(w http.ResponseWriter, r *http.Request, archivePath, filename string) {
	defer os.Remove(archivePath)
	f, err := os.Open(archivePath)
	if err != nil {
		writeWorkspaceError(w, err, true)
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		writeWorkspaceError(w, err, true)
		return
	}
	w.Header().Set("Content-Type", "application/zip")
	filename = escapeFilename(filename)
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": filename}))
	http.ServeContent(w, r, filename, info.ModTime(), f)
}

func serveDaemonFile(w http.ResponseWriter, r *http.Request, file DaemonFile, preserveNativeMIME bool) {
	name := file.Name
	if name == "" {
		name = "file"
	}
	typeName := file.ContentType
	if typeName == "" {
		typeName = workspace.ContentType(name)
	}
	if typeName == "" {
		typeName = "application/octet-stream"
	}
	w.Header().Set("Cache-Control", "no-cache")
	if preserveNativeMIME || isNativeMIME(typeName, name) {
		w.Header().Set("Content-Type", typeName)
		http.ServeContent(w, r, name, time.Time{}, bytes.NewReader(file.Content))
		return
	}
	if utf8.Valid(file.Content) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		_, _ = io.Copy(w, bytes.NewReader(file.Content))
		return
	}
	w.Header().Set("Content-Type", typeName)
	_, _ = w.Write(file.Content)
}

func isNativeMIME(mimeType, name string) bool {
	if strings.HasPrefix(mimeType, "image/") || strings.HasPrefix(mimeType, "video/") || strings.HasPrefix(mimeType, "audio/") || mimeType == "application/pdf" {
		return true
	}
	ext := strings.ToLower(filepath.Ext(name))
	return strings.HasPrefix(mimeType, "application/vnd.") || ext == ".heic" || ext == ".heif"
}

func routeValues(r *http.Request, valueName string) (sessionID, tail string) {
	sessionID = r.PathValue("session_id")
	tail = r.PathValue(valueName)
	if sessionID != "" {
		// A wildcard value may intentionally begin with a slash when the
		// client requested an encoded absolute /root path. Keep it intact so
		// the workspace resolver can distinguish that namespace from a
		// relative path.
		return sessionID, tail
	}
	// Unit tests and callers using a custom router do not necessarily populate
	// PathValue. Parse the stable API prefix as a compatibility fallback. The
	// file-path value is shared by /files and /serve, so infer the marker from
	// the URL rather than silently treating /serve as /files.
	// Parse the escaped path so an encoded slash remains part of the wildcard
	// value and an encoded slash/backslash in the session id cannot silently
	// create a second path segment.
	parts := strings.Split(strings.TrimPrefix(r.URL.EscapedPath(), "/"), "/")
	if len(parts) < 3 || parts[0] != "api" || parts[1] != "sessions" {
		return "", ""
	}
	var err error
	sessionID, err = url.PathUnescape(parts[2])
	if err != nil {
		return "", ""
	}
	// When a handler is mounted behind a router that does not populate
	// PathValue, the auth middleware falls back to ?session_id. Never let that
	// compatibility path authorize one session while the URL targets another.
	if querySession := r.URL.Query().Get("session_id"); querySession != "" && querySession != sessionID {
		return "", ""
	}
	markers := []string{"ls", "download-dir"}
	if valueName == "workspace_path" {
		// Upload routes carry the destination directory in the same wildcard
		// slot as directory listing/archive routes.  Keep the fallback parser
		// aligned with the production route matcher when handlers are invoked
		// directly by tests or a custom router without PathValue fields.
		markers = []string{"ls", "download-dir", "upload"}
	}
	if valueName == "file_path" {
		markers = []string{"files", "serve"}
	}
	marker := ""
	for i := 3; i < len(parts); i++ {
		for _, candidate := range markers {
			if parts[i] == candidate {
				marker = candidate
				tail, err = url.PathUnescape(strings.Join(parts[i+1:], "/"))
				if err != nil {
					return "", ""
				}
				break
			}
		}
		if marker != "" {
			break
		}
	}
	return sessionID, tail
}

func escapeFilename(name string) string {
	// Keep every valid Unix filename character, including quotes and
	// backslashes. mime.FormatMediaType quotes/escapes those characters for
	// the header; only control characters must be replaced to avoid emitting
	// an unsafe Content-Disposition value.
	cleaned := strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f || (r >= 0x80 && r <= 0x9f) {
			return '_'
		}
		return r
	}, name)
	if cleaned == "" {
		return "session.zip"
	}
	return cleaned
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func writeWorkspaceError(w http.ResponseWriter, err error, archive bool) {
	status := http.StatusInternalServerError
	message := "Internal Server Error"
	switch {
	case errors.Is(err, workspace.ErrInvalidName), errors.Is(err, workspace.ErrInvalidPath), errors.Is(err, workspace.ErrRootOperation):
		status, message = http.StatusBadRequest, "Invalid workspace path"
	case errors.Is(err, workspace.ErrTooManyConflictingFiles):
		status, message = http.StatusConflict, "Too many conflicting files"
	case errors.Is(err, ErrAuthDependenciesUnavailable):
		status, message = http.StatusServiceUnavailable, "Workspace authorization is unavailable"
	case errors.Is(err, workspace.ErrOutsideRoot):
		status, message = http.StatusForbidden, "Access denied"
	case errors.Is(err, workspace.ErrSymlink):
		status, message = http.StatusBadRequest, "Symbolic links are not supported"
	case errors.Is(err, workspace.ErrNotRegular):
		status, message = http.StatusNotFound, "File not found"
	case errors.Is(err, workspace.ErrNotDirectory):
		status, message = http.StatusNotFound, "Directory not found"
	case errors.Is(err, workspace.ErrUnsupported):
		status, message = http.StatusBadRequest, "Unsupported file type"
	case errors.Is(err, workspace.ErrArchiveTooLarge):
		status, message = http.StatusRequestEntityTooLarge, "Directory is too large to download"
	case errors.Is(err, fs.ErrNotExist):
		if archive {
			status, message = http.StatusNotFound, "Directory not found"
		} else {
			status, message = http.StatusNotFound, "File not found"
		}
	case errors.Is(err, workspace.ErrSessionMissing):
		status, message = http.StatusNotFound, "Session not found"
	case errors.Is(err, sessions.ErrLegacySessionLayout):
		status, message = http.StatusGone, "session uses a legacy layout and cannot be opened"
	case errors.Is(err, workspace.ErrUserHomeMissing):
		status, message = http.StatusServiceUnavailable, "User workspace is unavailable"
	case errors.Is(err, sessions.ErrWorkspaceVersionTooNew):
		status, message = http.StatusConflict, err.Error()
	case errors.Is(err, ErrDaemonDelegateUnavailable):
		status, message = http.StatusNotImplemented, "Desktop workspace is unavailable"
	case errors.Is(err, ErrDaemonMutationUnavailable):
		status, message = http.StatusNotImplemented, "Desktop workspace mutations are unavailable"
	case errors.Is(err, ErrDaemonLookupUnavailable):
		status, message = http.StatusServiceUnavailable, "Workspace backend is unavailable"
	case errors.Is(err, ErrDaemonDownloadUnsupported):
		status, message = http.StatusConflict, "桌面工作区暂不支持直接下载整个文件夹"
	}
	writeDetailError(w, status, message)
}

// writeDetailError matches FastAPI's {"detail": "..."} error shape while
// keeping plain internal errors out of the response body.
func writeDetailError(w http.ResponseWriter, status int, detail string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"detail": detail})
}
