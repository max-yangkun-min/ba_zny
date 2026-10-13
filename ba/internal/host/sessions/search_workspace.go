package sessions

// Workspace resolution for the read-only file-index status check.  Session
// rows store paths visible inside the sandbox (normally /root/...), whereas
// the Go reader runs on the host/container where the user's files are mounted
// elsewhere.  Keep this mapping aligned with SessionManager's
// existing_sandbox_workspace_for_session semantics without creating anything.

import (
	"context"
	"errors"
	"github.com/blade-hq/blade-agent/ba/internal/sessioncap"
	"os"
	"path/filepath"
	"strings"
	"unicode"
)

const (
	searchContainerHome       = "/root"
	searchUserFilesRoot       = "/opt/box/files/users"
	searchAgentWorkspaceDir   = "智能助手工作空间"
	searchLocalUsersDirectory = "users"
)

// UserIDResolver translates an authenticated session owner into the id used
// by the host-side persistent files layout.  It is injected by the server so
// this low-level package does not need to know how Blade OS authenticates the
// lookup or how its result is cached.
type UserIDResolver func(context.Context, string) (string, error)

// ErrResolvedUserHomeMissing means Blade OS returned (or was expected to
// return) an authoritative owner id, but that user's mounted home is not
// available. Server handlers map this to HTTP 503 rather than confusing a
// temporarily unavailable mount with a missing session (404).
var ErrResolvedUserHomeMissing = errors.New("resolved session user home is unavailable")

// ResolveSessionOwner returns a copy of session with its storage owner id
// resolved.  Session.UserID is an OAuth/Casdoor subject in the database, while
// /opt/box/files/users is keyed by Blade OS's numeric id.  Callers resolving a
// production /root path or user home must pass the server's resolver here;
// leaving it nil preserves local/test behavior.
func ResolveSessionOwner(ctx context.Context, session Session, resolver UserIDResolver) (Session, error) {
	if resolver == nil || session.UserID == nil {
		return session, nil
	}
	ownerID := strings.TrimSpace(*session.UserID)
	if ownerID == "" || sessioncap.SessionID(ownerID) != "" {
		return session, nil
	}
	resolved, err := resolver(ctx, ownerID)
	if err != nil {
		return Session{}, err
	}
	resolved = strings.TrimSpace(resolved)
	if resolved == "" {
		return Session{}, errors.New("resolved session owner is empty")
	}
	copy := session
	copy.UserID = &resolved
	return copy, nil
}

// ResolveSessionWorkspace maps the runtime-visible session workspace path to
// the local/mock host namespace.  Production callers must use
// ResolveSessionWorkspaceWithResolver so the authenticated OAuth subject is
// translated through Blade OS before /opt/box/files/users is accessed.  This
// bool-only compatibility API intentionally never probes that global mount.
func ResolveSessionWorkspace(workspace string, session Session) (string, bool) {
	if path, ok := resolveSessionWorkspaceWithProductionRootMode(workspace, session, "", false); ok {
		return path, true
	}
	// Sessions created before workspace_path was persisted still use the
	// canonical runtime alias when a user id is available.
	// Treat an explicitly persisted empty value the same as NULL.  Older
	// session rows and a few cleanup paths use ``""`` when no standalone
	// workspace is bound; keeping it as an authoritative path makes callers
	// skip the normal per-user default and report a missing workspace instead.
	if (session.WorkspacePath == nil || strings.TrimSpace(*session.WorkspacePath) == "") &&
		session.UserID != nil && strings.TrimSpace(*session.UserID) != "" {
		runtimePath := "/root/智能助手工作空间/" + session.ID
		copy := session
		copy.WorkspacePath = &runtimePath
		return resolveSessionWorkspaceWithProductionRootMode(workspace, copy, "", false)
	}
	return "", false
}

func resolveSessionUserHomeWithProductionRoot(workspace string, session Session, productionRoot string) (string, bool) {
	if session.UserID == nil || strings.TrimSpace(*session.UserID) == "" {
		return "", false
	}
	userID := strings.TrimSpace(*session.UserID)
	if productionRoot != "" && allASCIIDigits(userID) {
		production := filepath.Join(productionRoot, userID)
		if existingSearchDirectoryUnder(productionRoot, production) {
			return production, true
		}
	}
	local := filepath.Join(workspace, searchLocalUsersDirectory, localSearchUserHomeName(userID))
	if info, err := os.Lstat(local); err == nil && info.IsDir() && info.Mode()&os.ModeSymlink == 0 {
		return local, true
	}
	mapped, ok := resolveSessionWorkspaceWithProductionRoot(workspace, session, productionRoot)
	if !ok {
		return "", false
	}
	marker := string(filepath.Separator) + searchAgentWorkspaceDir + string(filepath.Separator)
	idx := strings.LastIndex(mapped, marker)
	if idx < 0 {
		return "", false
	}
	return mapped[:idx], true
}

// ResolveSessionWorkspaceWithResolver is the context-aware form used by the
// server's production handlers. It resolves the OAuth subject before looking
// below /opt/box/files/users. When productionOnly is true, a missing
// authoritative mount never falls back to workspace/users; false selects the
// local/mock workspace/users layout and does not probe the production mount.
func ResolveSessionWorkspaceWithResolver(
	ctx context.Context,
	workspace string,
	session Session,
	resolver UserIDResolver,
	productionOnly bool,
) (string, bool, error) {
	if session.UserID != nil && sessioncap.SessionID(*session.UserID) != "" {
		productionOnly = false
	}
	needsUserHome := session.WorkspacePath == nil || sessionWorkspaceUsesUserHome(session.WorkspacePath)
	resolved := session
	if needsUserHome && resolver != nil {
		var err error
		resolved, err = ResolveSessionOwner(ctx, session, resolver)
		if err != nil {
			return "", false, err
		}
	}
	if productionOnly && needsUserHome && resolver == nil {
		return "", false, errors.New("production session owner resolver is unavailable")
	}
	productionRoot := ""
	if productionOnly {
		productionRoot = searchUserFilesRoot
		// A custom host-visible workspace does not depend on the persistent
		// /opt/box/files mount. Only the canonical /root alias (or the implicit
		// per-user default) requires an authoritative Blade OS home check.
		if needsUserHome {
			if _, ok := resolveSessionUserHomeAtProductionRoot(resolved, productionRoot); !ok {
				return "", false, ErrResolvedUserHomeMissing
			}
		}
	}
	path, ok := resolveSessionWorkspaceWithProductionRootMode(workspace, resolved, productionRoot, productionOnly)
	return path, ok, nil
}

// ResolveSessionUserHomeWithResolver is the context-aware form used by the
// server's production handlers. It resolves the OAuth subject before looking
// below /opt/box/files/users; a failed authoritative lookup is returned to the
// caller instead of being hidden by the bool-only local helper. Local/mock
// mode deliberately reports no persistent home so callers retain the
// session-local .root fallback.
func ResolveSessionUserHomeWithResolver(
	ctx context.Context,
	workspace string,
	session Session,
	resolver UserIDResolver,
	productionOnly bool,
) (string, bool, error) {
	if session.UserID != nil && sessioncap.SessionID(*session.UserID) != "" {
		path := filepath.Join(workspace, searchLocalUsersDirectory, *session.UserID)
		if info, err := os.Lstat(path); err == nil && info.IsDir() && info.Mode()&os.ModeSymlink == 0 {
			return path, true, nil
		}
		return "", false, ErrResolvedUserHomeMissing
	}
	if productionOnly && resolver == nil {
		return "", false, errors.New("production session owner resolver is unavailable")
	}
	// Ownerless sessions predate the persistent user-home layout. Their
	// runtime metadata intentionally lives below <workspace>/<session>/.runtime
	// and callers should retain that local fallback instead of turning an
	// unrelated missing owner into a transient user-home failure.
	if session.UserID == nil || strings.TrimSpace(*session.UserID) == "" {
		return "", false, nil
	}
	// A local deployment deliberately leaves the user home unregistered. The
	// session workspace may still live below workspace/users/<owner>, but that
	// directory is a shared storage namespace containing sibling sessions. The
	// file API must keep using its session-local .root fallback instead of
	// treating the parent as an authenticated HOME. Only a configured Blade OS
	// mount is authoritative for a persistent user home.
	if !productionOnly {
		return "", false, nil
	}
	resolved, err := ResolveSessionOwner(ctx, session, resolver)
	if err != nil {
		return "", false, err
	}
	var path string
	var ok bool
	path, ok = resolveSessionUserHomeAtProductionRoot(resolved, searchUserFilesRoot)
	if !ok {
		return "", false, ErrResolvedUserHomeMissing
	}
	return path, ok, nil
}

func resolveSessionWorkspaceWithProductionRoot(
	workspace string, session Session, productionRoot string,
) (string, bool) {
	return resolveSessionWorkspaceWithProductionRootMode(workspace, session, productionRoot, false)
}

func resolveSessionWorkspaceWithProductionRootMode(
	workspace string, session Session, productionRoot string, productionOnly bool,
) (string, bool) {
	workspace = strings.TrimSpace(workspace)
	if workspace == "" || !validSearchPathComponent(session.ID) {
		return "", false
	}

	if session.WorkspacePath != nil {
		runtimePath := strings.TrimSpace(*session.WorkspacePath)
		if runtimePath != "" {
			if relative, ok := searchContainerRelative(runtimePath); ok {
				if productionRoot != "" {
					if root, found := resolveContainerWorkspace(productionRoot, session, relative); found {
						return root, true
					}
				}
				// A non-numeric OAuth subject does not name a directory in the
				// production files mount.  In that case a unique discovered home
				// is the only host-side mapping available.  Never apply that
				// heuristic to a numeric subject: if its authoritative directory
				// is absent, selecting another user's matching session path would
				// expose the wrong user's files.
				if productionRoot != "" && !productionOnly && sessionUserID(session) != "" && !allASCIIDigits(sessionUserID(session)) {
					if root, found := discoverProductionUserWorkspace(productionRoot, relative); found {
						return root, true
					}
				}
				// A /root path is a sandbox-visible path.  If the production
				// user-home mount is not present, try the same deterministic local
				// user-home fallback as Python's SessionManager.
				if !productionOnly {
					if root, found := resolveLocalUserWorkspace(workspace, session, relative); found {
						return root, true
					}
				}
				return "", false
			}
			// Non-container absolute paths are already host-visible. Python
			// resolves these configured paths before handing them to the file
			// layer, so a symlink-backed project workspace is valid here. The
			// server pins the selected root with OpenTrustedRoot before any
			// request touches it; the read-only indexer follows the same
			// authoritative path semantics.
			candidate := runtimePath
			if !filepath.IsAbs(candidate) {
				candidate = filepath.Join(workspace, candidate)
			}
			candidate = filepath.Clean(candidate)
			if existingConfiguredWorkspaceDirectory(candidate) {
				return candidate, true
			}
			return "", false
		}
	}

	if session.UserID != nil && strings.TrimSpace(*session.UserID) != "" {
		relative := filepath.Join(searchAgentWorkspaceDir, session.ID)
		if productionRoot != "" {
			if root, found := resolveContainerWorkspace(productionRoot, session, relative); found {
				return root, true
			}
		}
		if !productionOnly {
			if root, found := resolveLocalUserWorkspace(workspace, session, relative); found {
				return root, true
			}
		}
		if productionRoot != "" && !productionOnly && !allASCIIDigits(sessionUserID(session)) {
			if root, found := discoverProductionUserWorkspace(productionRoot, relative); found {
				return root, true
			}
		}
		return "", false
	}

	// Sessions without a user_id predate the unified user-home layout and use
	// the legacy per-session workspace under the configured state directory.
	legacy := filepath.Join(workspace, session.ID, "workspace")
	if existingSearchDirectory(legacy) {
		return legacy, true
	}
	return "", false
}

func resolveSessionUserHomeAtProductionRoot(session Session, productionRoot string) (string, bool) {
	userID := sessionUserID(session)
	if !allASCIIDigits(userID) {
		return "", false
	}
	production := filepath.Join(productionRoot, userID)
	if !existingSearchDirectoryUnder(productionRoot, production) {
		return "", false
	}
	return production, true
}

func searchContainerRelative(path string) (string, bool) {
	if path != searchContainerHome && !strings.HasPrefix(path, searchContainerHome+"/") {
		return "", false
	}
	relative := strings.TrimPrefix(path, searchContainerHome)
	relative = strings.TrimPrefix(relative, "/")
	if relative == "" {
		return "", true
	}
	parts := strings.Split(relative, "/")
	for _, part := range parts {
		if part == "" || part == "." || part == ".." || strings.ContainsRune(part, '\x00') || strings.ContainsRune(part, '\\') {
			return "", false
		}
	}
	return filepath.Join(parts...), true
}

func resolveContainerWorkspace(productionRoot string, session Session, relative string) (string, bool) {
	userID := sessionUserID(session)
	if userID == "" {
		return "", false
	}
	// Blade OS currently exposes numeric OS ids in its files mount.  Never
	// treat a non-numeric OAuth subject as a directory name here; discovery
	// below only accepts one unique matching production path.
	if !allASCIIDigits(userID) {
		return "", false
	}
	root := filepath.Join(productionRoot, userID, relative)
	if !existingSearchDirectoryUnder(productionRoot, root) {
		return "", false
	}
	return root, true
}

func sessionUserID(session Session) string {
	if session.UserID == nil {
		return ""
	}
	return strings.TrimSpace(*session.UserID)
}

func sessionWorkspaceUsesUserHome(path *string) bool {
	if path == nil {
		return true
	}
	value := strings.TrimSpace(*path)
	if value == "" {
		return true
	}
	_, ok := searchContainerRelative(value)
	return ok
}

func resolveLocalUserWorkspace(workspace string, session Session, relative string) (string, bool) {
	if session.UserID == nil || strings.TrimSpace(*session.UserID) == "" {
		return "", false
	}
	userHome := filepath.Join(
		workspace,
		searchLocalUsersDirectory,
		localSearchUserHomeName(*session.UserID),
	)
	root := filepath.Join(userHome, relative)
	if !existingSearchDirectoryUnder(workspace, root) {
		return "", false
	}
	return root, true
}

func discoverProductionUserWorkspace(productionRoot, relative string) (string, bool) {
	entries, err := os.ReadDir(productionRoot)
	if err != nil {
		return "", false
	}
	var matches []string
	for _, entry := range entries {
		if !entry.IsDir() || entry.Type()&os.ModeSymlink != 0 {
			continue
		}
		candidate := filepath.Join(productionRoot, entry.Name(), relative)
		if existingSearchDirectoryUnder(productionRoot, candidate) {
			matches = append(matches, candidate)
			if len(matches) > 1 {
				return "", false
			}
		}
	}
	if len(matches) != 1 {
		return "", false
	}
	return matches[0], true
}

func localSearchUserHomeName(userID string) string {
	var builder strings.Builder
	invalid := false
	for _, r := range userID {
		valid := r == '_' || r == '-' || r == '.' || r < unicode.MaxASCII &&
			((r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9'))
		if valid {
			if invalid {
				builder.WriteByte('-')
				invalid = false
			}
			builder.WriteRune(r)
		} else {
			invalid = true
		}
	}
	if invalid {
		builder.WriteByte('-')
	}
	name := strings.Trim(builder.String(), "/.")
	if name == "" {
		return "anon"
	}
	return name
}

func allASCIIDigits(value string) bool {
	if value == "" {
		return false
	}
	for _, r := range value {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}

func validSearchPathComponent(value string) bool {
	return value != "" && value != "." && value != ".." &&
		!strings.ContainsAny(value, "/\\") && !strings.ContainsRune(value, '\x00') &&
		filepath.Clean(value) == value
}

func existingSearchDirectory(path string) bool {
	info, err := os.Lstat(path)
	return err == nil && info.IsDir() && info.Mode()&os.ModeSymlink == 0
}

// existingConfiguredWorkspaceDirectory accepts a symlink leaf because the
// session/project workspace path is an authoritative configured location.
// Callers serving files must pin this path through workspace.OpenTrustedRoot;
// this helper only answers whether the configured target currently resolves to
// a directory.
func existingConfiguredWorkspaceDirectory(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.IsDir()
}

// existingSearchDirectoryUnder checks every component below a trusted anchor,
// preventing a symlinked user/session directory from redirecting the status
// probe outside the selected files root.
func existingSearchDirectoryUnder(anchor, path string) bool {
	anchorAbs, err := filepath.Abs(anchor)
	if err != nil {
		return false
	}
	pathAbs, err := filepath.Abs(path)
	if err != nil {
		return false
	}
	relative, err := filepath.Rel(filepath.Clean(anchorAbs), filepath.Clean(pathAbs))
	if err != nil || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
		return false
	}
	if !existingSearchDirectory(filepath.Clean(anchorAbs)) {
		return false
	}
	current := filepath.Clean(anchorAbs)
	for _, part := range strings.Split(relative, string(filepath.Separator)) {
		if part == "" || part == "." || part == ".." {
			continue
		}
		current = filepath.Join(current, part)
		info, statErr := os.Lstat(current)
		if statErr != nil || info.Mode()&os.ModeSymlink != 0 {
			return false
		}
	}
	return existingSearchDirectory(current)
}
