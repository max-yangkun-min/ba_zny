package server

// Export and public-share handlers for stage 1-18 (#2225).  They are kept
// unregistered on purpose; #2226 owns the nginx/HTTP cut-over.  The callbacks
// make this slice usable with both the current session reader and the history
// projector introduced by the preceding migration slices.

import (
	"archive/zip"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/host/workspace"
)

const (
	ExportPath      = "/api/sessions/{session_id}/export"
	SharePath       = "/api/sessions/{session_id}/share"
	RevokeSharePath = "/api/sessions/{session_id}/share/{token}"
	PublicSharePath = "/api/share/{token}"
)

// SharedTurns loads the same projected turns returned by the history route.
// Keeping it as a callback avoids a second, subtly different projection
// implementation; #2226 wires it to HistoryHandler.
type SharedTurns func(context.Context, string) (any, error)

// WorkspaceVersionChecker rejects history written by a newer server before a
// metadata-only share is serialized.  It is optional for small fixture
// handlers; production wiring supplies the same checker as history routes.
type WorkspaceVersionChecker func(context.Context, string) error

type ExportSource struct {
	Workspace, Metadata, SkillSnapshot string
	RequireSkillSnapshot               bool
}

type ExportSourceResolver func(context.Context, string) (ExportSource, error)

// errExportProjectLookupUnavailable distinguishes an Agent Board metadata
// lookup failure from client-side export input errors.  The latter are 400s;
// a database failure must remain a server error instead of being exposed as a
// malformed request.
var errExportProjectLookupUnavailable = errors.New("project session metadata lookup unavailable")

type ExportShareOptions struct {
	Database              *sql.DB
	Auth                  *auth.Client
	Reader                *sessions.Reader
	ResolveSource         ExportSourceResolver
	LoadSharedTurns       SharedTurns
	CheckWorkspaceVersion WorkspaceVersionChecker
}

type ExportShareHandler struct{ options ExportShareOptions }

func NewExportShareHandler(options ExportShareOptions) *ExportShareHandler {
	return &ExportShareHandler{options: options}
}

func (h *ExportShareHandler) ExportHandler() http.Handler {
	if h == nil || h.options.Auth == nil || h.options.Database == nil {
		return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			writeExportError(w, 500, "export auth is not configured")
		})
	}
	return daemonAwareAfterAuth(
		http.HandlerFunc(h.export),
		h.options.Reader,
		func(next http.Handler) http.Handler {
			return auth.RequireReadableSessionWithQueryToken(h.options.Auth, h.options.Database, next)
		},
	)
}

func (h *ExportShareHandler) CreateShareHandler() http.Handler {
	if h == nil || h.options.Auth == nil || h.options.Database == nil {
		return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { writeExportError(w, 500, "share auth is not configured") })
	}
	// Creating a share only writes the server-local session_shares row. It does
	// not need a daemon workspace delegate, so desktop-backed sessions keep the
	// same metadata-only capability as local sessions.
	return auth.RequireOwnedSession(h.options.Auth, h.options.Database, http.HandlerFunc(h.createShare))
}

// RevokeShareHandler revokes a share token belonging to the authenticated
// session owner.  The ownership middleware checks the path session before the
// handler scopes the update to the same session, preventing cross-session
// token revocation.
func (h *ExportShareHandler) RevokeShareHandler() http.Handler {
	if h == nil || h.options.Auth == nil || h.options.Database == nil {
		return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { writeExportError(w, 500, "share auth is not configured") })
	}
	// Revocation is likewise scoped to the authenticated session and the local
	// metadata table; it does not inspect or mutate a daemon workspace.
	return auth.RequireOwnedSession(h.options.Auth, h.options.Database, http.HandlerFunc(h.revokeShare))
}

func (h *ExportShareHandler) PublicShareHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth.ApplyCORS(w, r)
		h.publicShare(w, r)
	})
}

func (h *ExportShareHandler) createShare(w http.ResponseWriter, r *http.Request) {
	if h.options.Reader == nil {
		writeExportError(w, 500, "share reader is not configured")
		return
	}
	var body struct {
		TTLSeconds *int `json:"ttl_seconds"`
	}
	if r.Body != nil {
		data, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
		if err != nil {
			writeExportError(w, 400, "invalid request body")
			return
		}
		if len(strings.TrimSpace(string(data))) != 0 && json.Unmarshal(data, &body) != nil {
			writeExportError(w, 422, "invalid request body")
			return
		}
	}
	var ttl time.Duration
	hasTTL := body.TTLSeconds != nil
	if hasTTL {
		if *body.TTLSeconds < 1 {
			writeExportError(w, 422, "ttl_seconds must be at least 1")
			return
		}
		if int64(*body.TTLSeconds) > int64((time.Duration(1<<63-1))/time.Second) {
			writeExportError(w, 422, "ttl_seconds is too large")
			return
		}
		ttl = time.Duration(*body.TTLSeconds) * time.Second
	}
	user, _ := auth.UserIDFromContext(r.Context())
	id := r.PathValue("session_id")
	token, err := h.options.Reader.CreateShare(r.Context(), id, &user, ttl, hasTTL)
	if err != nil {
		writeExportError(w, 500, "failed to create share")
		return
	}
	share, _ := h.options.Reader.GetShare(r.Context(), token)
	var expires any
	if share != nil && share.ExpiresAt != nil {
		expires = share.ExpiresAt.UTC().Format(time.RFC3339Nano)
	}
	writeExportJSON(w, 200, map[string]any{"token": token, "url": "/share/" + url.PathEscape(token), "expires_at": expires})
}

func (h *ExportShareHandler) revokeShare(w http.ResponseWriter, r *http.Request) {
	if h.options.Reader == nil {
		writeExportError(w, 500, "share reader is not configured")
		return
	}
	ok, err := h.options.Reader.RevokeShare(r.Context(), r.PathValue("token"), r.PathValue("session_id"))
	if err != nil {
		writeExportError(w, 500, "failed to revoke share")
		return
	}
	if !ok {
		writeExportError(w, 404, "Share link not found")
		return
	}
	writeExportJSON(w, 200, map[string]bool{"revoked": true})
}

func (h *ExportShareHandler) publicShare(w http.ResponseWriter, r *http.Request) {
	if h.options.Reader == nil || h.options.LoadSharedTurns == nil {
		writeExportError(w, 500, "share reader is not configured")
		return
	}
	sessionID, ok := h.sharedSession(w, r)
	if !ok {
		return
	}
	if checker := h.options.CheckWorkspaceVersion; checker != nil {
		if err := checker(r.Context(), sessionID); err != nil {
			historyError(w, err)
			return
		}
	}
	value, err := h.options.LoadSharedTurns(r.Context(), sessionID)
	if err != nil {
		historyError(w, err)
		return
	}
	shareImageReferences(value, sessionID, r.PathValue("token"))
	writeExportJSON(w, 200, value)
}

func (h *ExportShareHandler) sharedSession(w http.ResponseWriter, r *http.Request) (string, bool) {
	if h.options.Reader == nil {
		writeExportError(w, 500, "share reader is not configured")
		return "", false
	}
	token := r.PathValue("token")
	share, err := h.options.Reader.GetShare(r.Context(), token)
	if err != nil {
		writeExportError(w, 500, "failed to read share")
		return "", false
	}
	if share == nil {
		writeExportError(w, 404, "Share link not found")
		return "", false
	}
	if share.Revoked || (share.ExpiresAt != nil && share.ExpiresAt.Before(time.Now().UTC())) {
		writeExportError(w, 410, "Share link expired")
		return "", false
	}
	session, err := h.options.Reader.Get(r.Context(), share.SessionID)
	if err != nil {
		writeExportError(w, 500, "failed to read session")
		return "", false
	}
	if session == nil {
		writeExportError(w, 410, "Share link expired")
		return "", false
	}
	return share.SessionID, true
}

func redactSharedContext(value any) (any, error) {
	b, err := json.Marshal(value)
	if err != nil {
		return nil, err
	}
	dec := json.NewDecoder(strings.NewReader(string(b)))
	dec.UseNumber()
	var cloned any
	if err := dec.Decode(&cloned); err != nil {
		return nil, err
	}
	if items, ok := cloned.([]any); ok {
		for _, item := range items {
			if entry, ok := item.(map[string]any); ok && entry["kind"] == "context" {
				delete(entry, "message")
				stripInternalContextData(entry)
			}
		}
	}
	return cloned, nil
}

func (h *ExportShareHandler) export(w http.ResponseWriter, r *http.Request) {
	if h.options.Reader == nil || h.options.ResolveSource == nil {
		writeExportError(w, 500, "export is not configured")
		return
	}
	id := r.PathValue("session_id")
	session, err := h.options.Reader.Get(r.Context(), id)
	if err != nil {
		writeExportError(w, 500, "failed to read session")
		return
	}
	if session == nil {
		writeExportError(w, 404, "Session not found")
		return
	}
	source, err := h.options.ResolveSource(r.Context(), id)
	if err != nil {
		writeExportSourceError(w, err)
		return
	}
	// Project exports promise an immutable Solution/runtime snapshot. Validate
	// the complete tree before writing ZIP headers; otherwise a missing manifest
	// or required SKILL.md would produce a successful-looking archive that the
	// import path cannot restore.
	if source.RequireSkillSnapshot {
		if err := validateExportSolutionSnapshot(source, *session); err != nil {
			writeExportError(w, http.StatusBadRequest, err.Error())
			return
		}
	}
	files, err := collectExportFiles(id, source)
	if err != nil {
		writeExportError(w, 400, err.Error())
		return
	}
	metadata := map[string]any{"archive_layout": "flat", "solution_snapshot_required": source.RequireSkillSnapshot}
	metadata["intent"], metadata["template_id"], metadata["solution_id"], metadata["biz_role_id"] = session.Intent, session.TemplateID, session.SolutionID, session.BizRoleID
	name := session.Intent
	if name == "" {
		name = id
	}
	rawFilename := strings.Map(func(r rune) rune {
		if r < 32 || strings.ContainsRune(`/\\\"`, r) {
			return '_'
		}
		return r
	}, name) + ".zip"
	// Match Python's dual filename disposition: an ASCII fallback for old
	// clients plus RFC 5987 UTF-8 value for browsers that support it.
	asciiFilename := strings.Map(func(r rune) rune {
		if r > 0x7f {
			return '_'
		}
		return r
	}, rawFilename)
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", `attachment; filename="`+asciiFilename+`"; filename*=UTF-8''`+url.PathEscape(rawFilename))
	zw := zip.NewWriter(w)
	for _, f := range files {
		if err := writeExportFileSafe(zw, f); err != nil {
			var partial *exportPartialError
			if errors.As(err, &partial) && partial.started {
				// The ZIP header has already been emitted; continuing would return
				// a valid-looking archive containing a truncated user file.
				return
			}
			if !f.required {
				continue
			}
			// The response headers and any earlier entries have already been
			// written.  Do not close the writer here: closing emits a central
			// directory and makes the partial response look like a valid archive
			// that silently omitted a required file (and its metadata).
			return
		}
	}
	b, _ := json.MarshalIndent(metadata, "", "  ")
	if dst, e := zw.CreateHeader(&zip.FileHeader{Name: id + "/session_metadata.json", Method: zip.Deflate}); e == nil {
		_, _ = dst.Write(b)
	}
	_ = zw.Close()
}

type exportPartialError struct {
	started bool
	err     error
}

func (e *exportPartialError) Error() string { return e.err.Error() }
func (e *exportPartialError) Unwrap() error { return e.err }

type exportFile struct {
	path, archivePath string
	required          bool
	root, relative    string
}

func collectExportFiles(rootName string, source ExportSource) ([]exportFile, error) {
	if strings.TrimSpace(source.Workspace) == "" {
		return nil, errors.New("session workspace is unavailable")
	}
	roots := []struct {
		path, archive string
		required      bool
	}{{source.Workspace, rootName, false}}
	if source.Metadata != "" {
		roots = append(roots, struct {
			path, archive string
			required      bool
		}{source.Metadata, rootName + "/.blade", source.RequireSkillSnapshot})
	}
	if source.SkillSnapshot != "" {
		roots = append(roots, struct {
			path, archive string
			required      bool
		}{source.SkillSnapshot, rootName + "/.blade/session-skills", source.RequireSkillSnapshot})
	}
	var out []exportFile
	explicitRoots := make([]string, 0, len(roots)-1)
	for _, root := range roots[1:] {
		if resolved, err := filepath.EvalSymlinks(root.path); err == nil {
			explicitRoots = append(explicitRoots, resolved)
		}
	}
	for index, root := range roots {
		items, err := walkExportRoot(root.path, root.archive, root.required, index == 0, explicitRoots)
		if err != nil {
			return nil, err
		}
		out = append(out, items...)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].archivePath < out[j].archivePath })
	return out, nil
}

func walkExportRoot(root, archive string, required, workspace bool, excludedRoots []string) ([]exportFile, error) {
	info, err := os.Lstat(root)
	if err != nil {
		if !required {
			return nil, nil
		}
		return nil, fmt.Errorf("export root unavailable: %s", root)
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		if required {
			return nil, fmt.Errorf("export root is not a directory: %s", root)
		}
		return nil, nil
	}
	var out []exportFile
	err = filepath.WalkDir(root, func(path string, entry os.DirEntry, walkErr error) error {
		if walkErr != nil {
			if required {
				return walkErr
			}
			return nil
		}
		if path == root {
			return nil
		}
		if workspace {
			if resolved, err := filepath.EvalSymlinks(path); err == nil {
				for _, excluded := range excludedRoots {
					if resolved == excluded {
						if entry.IsDir() {
							return filepath.SkipDir
						}
						return nil
					}
				}
			}
		}
		rel, _ := filepath.Rel(root, path)
		parts := strings.Split(filepath.ToSlash(rel), "/")
		// Import sources are temporary metadata, never part of an export.
		if len(parts) == 1 && strings.HasSuffix(archive, "/.blade") && strings.HasPrefix(entry.Name(), ".history-import-") && strings.HasSuffix(entry.Name(), ".zip") {
			if entry.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		// The workspace root is user data; .blade and the metadata filename are
		// platform-owned and are emitted from their authoritative roots below.
		if workspace && parts[0] == "session_metadata.json" {
			return fmt.Errorf("workspace contains reserved name: %s", path)
		}
		if workspace && parts[0] == ".blade" {
			if len(parts) == 1 {
				if entry.IsDir() {
					return nil // inspect children; platform cache subdirectories are excluded below
				}
				return fmt.Errorf("workspace contains reserved name: %s", path)
			}
			if len(parts) > 1 && (parts[1] == "preview-cache" || parts[1] == "skill_results") {
				if len(parts) == 2 && entry.IsDir() {
					return filepath.SkipDir
				}
				return nil
			}
			return fmt.Errorf("workspace contains reserved name: %s", path)
		}
		for _, part := range parts {
			if part == "node_modules" || part == ".venv" || part == "__pycache__" {
				if required {
					return fmt.Errorf("export root contains ignored directory: %s", path)
				}
				if entry.IsDir() {
					return filepath.SkipDir
				}
				return nil
			}
		}
		if entry.Type()&os.ModeSymlink != 0 {
			if required {
				return fmt.Errorf("export root contains symlink: %s", path)
			}
			if entry.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if !entry.Type().IsRegular() {
			return nil
		}
		out = append(out, exportFile{path: path, archivePath: archive + "/" + filepath.ToSlash(rel), required: required, root: root, relative: rel})
		return nil
	})
	return out, err
}

func writeExportFileSafe(zw *zip.Writer, f exportFile) error {
	src, err := sessions.OpenRegularNoFollow(f.root, f.relative)
	if err != nil {
		return &exportPartialError{err: err}
	}
	defer src.Close()
	info, err := src.Stat()
	if err != nil {
		return &exportPartialError{err: err}
	}
	method := uint16(zip.Deflate)
	if storedExtensions[strings.ToLower(filepath.Ext(f.path))] {
		method = zip.Store
	}
	h, err := zip.FileInfoHeader(info)
	if err != nil {
		return &exportPartialError{err: err}
	}
	h.Name, h.Method = f.archivePath, method
	dst, err := zw.CreateHeader(h)
	if err != nil {
		return &exportPartialError{err: err}
	}
	_, err = io.Copy(dst, src)
	if err != nil {
		return &exportPartialError{started: true, err: err}
	}
	return nil
}

func writeExportFile(zw *zip.Writer, archive, path string) error {
	src, err := os.Open(path)
	if err != nil {
		return err
	}
	defer src.Close()
	info, err := src.Stat()
	if err != nil {
		return err
	}
	method := uint16(zip.Deflate)
	if storedExtensions[strings.ToLower(filepath.Ext(path))] {
		method = zip.Store
	}
	h, err := zip.FileInfoHeader(info)
	if err != nil {
		return err
	}
	h.Name = archive
	h.Method = method
	dst, err := zw.CreateHeader(h)
	if err != nil {
		return err
	}
	_, err = io.Copy(dst, src)
	return err
}

var storedExtensions = map[string]bool{".mp4": true, ".webm": true, ".mov": true, ".mkv": true, ".avi": true, ".wmv": true, ".flv": true, ".m4v": true, ".ogv": true, ".mp3": true, ".wav": true, ".flac": true, ".m4a": true, ".aac": true, ".ogg": true, ".oga": true, ".jpg": true, ".jpeg": true, ".png": true, ".gif": true, ".webp": true, ".heic": true, ".zip": true, ".gz": true, ".xz": true, ".bz2": true, ".7z": true, ".rar": true, ".pdf": true}

func writeExportJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func writeExportSourceError(w http.ResponseWriter, err error) {
	// ResolveSource crosses the storage/runtime boundary. Preserve the same
	// retryable/not-found statuses as the workspace handlers instead of turning
	// a temporary Blade OS or database outage into a client-side 400.
	switch {
	case errors.Is(err, workspace.ErrUserHomeMissing),
		errors.Is(err, ErrDaemonLookupUnavailable),
		errors.Is(err, workspace.ErrSessionMissing):
		writeWorkspaceError(w, err, false)
	case errors.Is(err, errExportProjectLookupUnavailable):
		writeExportError(w, http.StatusInternalServerError, "session project metadata is unavailable")
	default:
		writeExportError(w, http.StatusBadRequest, err.Error())
	}
}

func writeExportError(w http.ResponseWriter, status int, detail string) {
	writeExportJSON(w, status, map[string]string{"detail": detail})
}
