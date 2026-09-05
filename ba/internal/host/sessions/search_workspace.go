package sessions

// Workspace resolution for the read-only file-index status check.  Session
// rows store paths visible inside the sandbox (normally /root/...), whereas
// the Go reader runs on the host/container where the user's files are mounted
// elsewhere.  Keep this mapping aligned with SessionManager's
// existing_sandbox_workspace_for_session semantics without creating anything.

import (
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

// resolveSessionWorkspace returns an existing, non-symlink directory for the
// session's authoritative workspace.  The bool is false when the path is
// missing, malformed, ambiguous, or unsafe; callers must then report that no
// locally indexable workspace is available rather than probing a guessed path.
func resolveSessionWorkspace(workspace string, session Session) (string, bool) {
	return resolveSessionWorkspaceWithProductionRoot(workspace, session, searchUserFilesRoot)
}

func resolveSessionWorkspaceWithProductionRoot(
	workspace string, session Session, productionRoot string,
) (string, bool) {
	workspace = strings.TrimSpace(workspace)
	if workspace == "" || !validSearchPathComponent(session.ID) {
		return "", false
	}

	if session.WorkspacePath != nil {
		runtimePath := strings.TrimSpace(*session.WorkspacePath)
		if runtimePath != "" {
			if relative, ok := searchContainerRelative(runtimePath); ok {
				if root, found := resolveContainerWorkspace(productionRoot, session, relative); found {
					return root, true
				}
				// A non-numeric OAuth subject does not name a directory in the
				// production files mount.  In that case a unique discovered home
				// is the only host-side mapping available.  Never apply that
				// heuristic to a numeric subject: if its authoritative directory
				// is absent, selecting another user's matching session path would
				// expose the wrong user's files.
				if sessionUserID(session) != "" && !allASCIIDigits(sessionUserID(session)) {
					if root, found := discoverProductionUserWorkspace(productionRoot, relative); found {
						return root, true
					}
				}
				// A /root path is a sandbox-visible path.  If the production
				// user-home mount is not present, try the same deterministic local
				// user-home fallback as Python's SessionManager.
				if root, found := resolveLocalUserWorkspace(workspace, session, relative); found {
					return root, true
				}
				return "", false
			}
			// Non-container absolute paths are already host-visible.  Python
			// resolves these directly; retain that behavior but never accept a
			// symlink leaf as an indexing root.
			candidate := runtimePath
			if !filepath.IsAbs(candidate) {
				candidate = filepath.Join(workspace, candidate)
			}
			candidate = filepath.Clean(candidate)
			if existingSearchDirectory(candidate) {
				return candidate, true
			}
			return "", false
		}
	}

	if session.UserID != nil && strings.TrimSpace(*session.UserID) != "" {
		relative := filepath.Join(searchAgentWorkspaceDir, session.ID)
		if root, found := resolveContainerWorkspace(productionRoot, session, relative); found {
			return root, true
		}
		if root, found := resolveLocalUserWorkspace(workspace, session, relative); found {
			return root, true
		}
		if !allASCIIDigits(sessionUserID(session)) {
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
