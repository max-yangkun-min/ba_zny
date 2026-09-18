// Package workspace implements the read side of the session workspace file
// API.  It deliberately has no knowledge of HTTP or authentication so that
// the same path and archive rules can be used by the Go server and by
// differential tests.
package workspace

import (
	"archive/zip"
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

var (
	ErrOutsideRoot = errors.New("workspace path is outside root")
	ErrSymlink     = errors.New("workspace path contains a symbolic link")
	// errDanglingSymlink is a symlink-specific form of ErrSymlink used while
	// listing a directory.  Python's list endpoint keeps a dangling link as a
	// file-like entry, even though attempts to read it are rejected.  Keeping a
	// distinct sentinel lets List tolerate that one child without weakening the
	// fail-closed handling for links that escape the workspace or form cycles.
	errDanglingSymlink = &danglingSymlinkError{}
	ErrNotRegular      = errors.New("workspace target is not a regular file")
	ErrNotDirectory    = errors.New("workspace target is not a directory")
	ErrUnsupported     = errors.New("workspace target has an unsupported file type")
	ErrSessionMissing  = errors.New("session workspace is not available")
	ErrUserHomeMissing = errors.New("authenticated user home is not available")
)

type danglingSymlinkError struct{}

func (*danglingSymlinkError) Error() string {
	return "workspace path contains a dangling symbolic link"
}

// Preserve the public symlink classification used by OpenRegular and the
// HTTP mapper while allowing callers that care about directory projection to
// identify a missing link target precisely.
func (*danglingSymlinkError) Is(target error) bool { return target == ErrSymlink }

const (
	MaxArchiveFiles = 10_000
	MaxArchiveBytes = 512 << 20
)

// Python's list_dir intentionally hides only these names.  The larger set
// below is used by download-dir, where generated dependencies are never user
// data and can be very large.
var hiddenDirNames = map[string]struct{}{"__pycache__": {}}
var archiveIgnoredDirNames = map[string]struct{}{
	"__pycache__": {}, ".cache": {}, ".git": {}, ".mypy_cache": {},
	".next": {}, ".nuxt": {}, ".pnpm-store": {}, ".pytest_cache": {},
	".ruff_cache": {}, ".tox": {}, ".turbo": {}, ".venv": {}, ".vite": {},
	".yarn": {}, "build": {}, "coverage": {}, "dist": {}, "env": {},
	"node_modules": {}, "venv": {},
}
var hiddenFileSuffixes = map[string]struct{}{".pyc": {}, ".pyo": {}}

// Resolver maps a session id and a user-visible path to a local workspace.
// Root is the same workspace root passed to Python Engine.  A custom session
// root can be supplied for project/desktop runtimes; when it is absent the
// canonical <Root>/<session>/workspace layout is used.
type Resolver struct {
	Root             string
	SessionWorkspace func(context.Context, string) (string, error)
	// TrustedSessionWorkspace returns a root pinned by the session manager
	// before untrusted workspace code starts. It is the only callback allowed
	// to return a root symlink; ordinary SessionWorkspace paths are opened with
	// no-follow semantics and pinned for the duration of each operation.
	TrustedSessionWorkspace func(context.Context, string) (*PinnedRoot, error)
	// OwnedTrustedSessionWorkspace transfers ownership of the returned pin to
	// the resolver. The resolver clones it for the request and closes the
	// callback's pin immediately, so per-request callbacks cannot leak a
	// descriptor. Use TrustedSessionWorkspace when the callback retains a
	// long-lived pin itself.
	OwnedTrustedSessionWorkspace func(context.Context, string) (*PinnedRoot, error)
	// UserHome resolves the authenticated user's persistent host directory.
	// The user id is passed explicitly so a caller cannot accidentally map a
	// /root URL to a process-global or another user's home directory.
	UserHome func(context.Context, string, string) (string, error)
	// TrustedUserHome has the same contract as TrustedSessionWorkspace for a
	// user-home root that is intentionally represented by a symlink.
	TrustedUserHome func(context.Context, string, string) (*PinnedRoot, error)
	// AllowUserHome can deny the persistent /root namespace for shared
	// sessions. Nil preserves standalone resolver behavior.
	AllowUserHome func(context.Context) bool
	// SyncResourceIndex is an optional best-effort callback invoked after a
	// successful mutation. It lets the server refresh the generated
	// skill_data/resource index without coupling this package to the skills
	// implementation.
	SyncResourceIndex func(context.Context, string, []string)
}

// NewResolver constructs a resolver.  Root descriptors are pinned for the
// lifetime of each operation; trusted callbacks can retain a longer-lived
// descriptor and return it for cloning on every request.
func NewResolver(root string) Resolver {
	return Resolver{Root: root}
}

func (r Resolver) pinRoot(path string, trusted *PinnedRoot) (*PinnedRoot, error) {
	if trusted != nil {
		return trusted.clone()
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	abs = filepath.Clean(abs)
	// Do not cache a descriptor selected from an ordinary pathname.  The
	// operation owns the returned descriptor and closes it after all opens have
	// been completed; this avoids both descriptor leaks and stale workspace
	// identities after session cleanup.
	return pinUntrustedRoot(abs)
}

type resolvedPath struct {
	path     string
	root     string
	userHome bool
	pin      *PinnedRoot
}

func (r Resolver) sessionWorkspace(ctx context.Context, sessionID string) (string, error) {
	if !validSessionID(sessionID) {
		return "", ErrSessionMissing
	}
	if r.SessionWorkspace != nil {
		path, err := r.SessionWorkspace(ctx, sessionID)
		if err != nil {
			return "", err
		}
		if path == "" {
			return "", ErrSessionMissing
		}
		return filepath.Clean(path), nil
	}
	if r.Root == "" {
		return "", ErrSessionMissing
	}
	return filepath.Join(r.Root, sessionID, "workspace"), nil
}

func validSessionID(id string) bool {
	return id != "" && id != "." && id != ".." &&
		!strings.ContainsAny(id, "/\\\x00")
}

// Resolve returns a lexical path under the session workspace.  It does not
// follow the final component; callers choose whether a missing leaf is valid
// for a write operation.  Read-only callers should use OpenRegular/OpenDir,
// which perform a second lstat/open check.
func (r Resolver) Resolve(ctx context.Context, sessionID, rawPath string) (string, error) {
	return r.ResolveForUser(ctx, "", sessionID, rawPath)
}

// ResolveForUser is Resolve with the authenticated user identity needed for
// the /root user-home namespace.
func (r Resolver) ResolveForUser(ctx context.Context, userID, sessionID, rawPath string) (string, error) {
	target, err := r.resolveTarget(ctx, userID, sessionID, rawPath)
	if err != nil {
		return "", err
	}
	defer target.pin.Close()
	return target.path, nil
}

func (r Resolver) resolveTarget(ctx context.Context, userID, sessionID, rawPath string) (resolvedPath, error) {
	workspaceRoot, err := r.sessionWorkspace(ctx, sessionID)
	if err != nil {
		return resolvedPath{}, err
	}
	// Keep this decision based on the authoritative path selected by the
	// session manager, before canonicalizing a trusted root symlink. A custom
	// project workspace must not accidentally claim the conventional
	// /root/智能助手工作空间/<session> URL alias.
	allowSessionAlias := sessionWorkspaceAliasAllowed(workspaceRoot, sessionID)
	var workspacePin *PinnedRoot
	if r.OwnedTrustedSessionWorkspace != nil {
		workspacePin, err = r.OwnedTrustedSessionWorkspace(ctx, sessionID)
		if err == nil && workspacePin == nil {
			err = ErrSessionMissing
		}
		if err == nil {
			cloned, cloneErr := workspacePin.clone()
			_ = workspacePin.Close()
			workspacePin, err = cloned, cloneErr
		}
	} else if r.TrustedSessionWorkspace != nil {
		workspacePin, err = r.TrustedSessionWorkspace(ctx, sessionID)
		if err == nil && workspacePin == nil {
			err = ErrSessionMissing
		}
		if err == nil {
			workspacePin, err = workspacePin.clone()
		}
	} else {
		workspacePin, err = r.pinRoot(workspaceRoot, nil)
	}
	if err != nil {
		return resolvedPath{}, err
	}
	workspaceRoot = workspacePin.path
	if rawPath == "" {
		rawPath = "."
	}
	if strings.IndexByte(rawPath, 0) >= 0 {
		_ = workspacePin.Close()
		return resolvedPath{}, ErrOutsideRoot
	}
	root := workspaceRoot
	rootPin := workspacePin
	userHome := false

	// URL paths are POSIX-like even on Windows.  Reject both separators in
	// traversal components so a request cannot become unsafe after a platform
	// conversion.  A leading slash is handled below as a supported canonical
	// /root/智能助手工作空间/<session> alias.  The parent directory and sibling
	// sessions remain part of the authenticated /root namespace and must not be
	// mistaken for this session's alias.
	if aliasPath, ok := sessionWorkspaceAlias(rawPath, sessionID, allowSessionAlias); ok {
		rawPath = aliasPath
	} else if homePath, ok := userHomePath(rawPath); ok {
		if userID == "" {
			_ = workspacePin.Close()
			return resolvedPath{}, ErrUserHomeMissing
		}
		allowPersistentHome := true
		if r.AllowUserHome != nil {
			allowPersistentHome = r.AllowUserHome(ctx)
		}
		// Python deliberately maps a shared-session viewer's /root namespace to
		// the session-local sandbox/.root directory.  It must not resolve the
		// viewer's persistent home, but rejecting the namespace outright would
		// break existing shared-session file URLs.  Pin the .root child from the
		// already-authoritative workspace descriptor so this fallback cannot be
		// redirected by a pathname replacement.
		if !allowPersistentHome {
			homePin, homeErr := pinSessionLocalRoot(workspacePin)
			if homeErr != nil {
				_ = workspacePin.Close()
				return resolvedPath{}, homeErr
			}
			_ = workspacePin.Close()
			rootPin = homePin
			root = homePin.path
			rawPath = homePath
			userHome = true
		} else {
			if r.UserHome == nil && r.TrustedUserHome == nil {
				_ = workspacePin.Close()
				return resolvedPath{}, ErrUserHomeMissing
			}
			var homePin *PinnedRoot
			if r.TrustedUserHome != nil {
				homePin, err = r.TrustedUserHome(ctx, userID, sessionID)
				if err == nil && homePin == nil {
					err = ErrUserHomeMissing
				}
				if err == nil {
					homePin, err = homePin.clone()
				}
			} else {
				root, err = r.UserHome(ctx, userID, sessionID)
				if err == nil && root == "" {
					err = ErrUserHomeMissing
				}
				if err == nil {
					homePin, err = r.pinRoot(root, nil)
				}
			}
			if err == nil && homePin == nil {
				err = ErrUserHomeMissing
			}
			if err != nil {
				_ = workspacePin.Close()
				return resolvedPath{}, err
			}
			_ = workspacePin.Close()
			rootPin = homePin
			root = homePin.path
			rawPath = homePath
			userHome = true
		}
	} else if filepath.IsAbs(rawPath) || strings.HasPrefix(rawPath, "/") || isWindowsAbsolute(rawPath) {
		_ = rootPin.Close()
		return resolvedPath{}, ErrOutsideRoot
	}

	parts, err := safeParts(rawPath)
	if err != nil {
		_ = rootPin.Close()
		return resolvedPath{}, err
	}

	candidate := root
	for index, part := range parts {
		// .blade belongs to session metadata, not the user workspace.  Check
		// before touching the filesystem so a missing path is still forbidden.
		// Only the session-root component is reserved; a nested project may
		// legitimately contain a directory named .blade.
		if !userHome && index == 0 && isProtectedMetadataName(part) {
			_ = rootPin.Close()
			return resolvedPath{}, ErrOutsideRoot
		}
		candidate = filepath.Join(candidate, part)
	}
	if !within(candidate, root) {
		_ = rootPin.Close()
		return resolvedPath{}, ErrOutsideRoot
	}
	return resolvedPath{path: candidate, root: root, userHome: userHome, pin: rootPin}, nil
}

func rejectProtectedMetadataPath(root, path string) error {
	rel, err := filepath.Rel(root, path)
	if err != nil || rel == "." {
		return nil
	}
	parts := strings.Split(rel, string(filepath.Separator))
	if len(parts) > 0 && isProtectedMetadataName(parts[0]) {
		return ErrOutsideRoot
	}
	return nil
}

// resolveReadTarget is kept as a small compatibility wrapper for package
// tests and callers that do not already own a pinned root. Request handlers
// must use resolvePinnedReadTarget below so the pathname is never re-resolved
// after the session manager selected its descriptor.
func resolveReadTarget(root, path string) (string, error) {
	pin, err := pinUntrustedRoot(root)
	if err != nil {
		return "", err
	}
	defer pin.Close()
	return resolvePinnedReadTarget(pin, root, path)
}

func resolveArchiveDirectory(root, path string) (string, error) {
	pin, err := pinUntrustedRoot(root)
	if err != nil {
		return "", err
	}
	defer pin.Close()
	return resolvePinnedArchiveDirectory(pin, root, path)
}

// userHomePath recognizes the container-visible /root namespace.  The
// session workspace alias is handled before this function, so
// /root/智能助手工作空间/<session> remains session-local.
func userHomePath(raw string) (string, bool) {
	p := filepath.ToSlash(raw)
	if p == "/root" {
		return ".", true
	}
	if strings.HasPrefix(p, "/root/") {
		return strings.TrimPrefix(p, "/root/"), true
	}
	return "", false
}

func safeParts(raw string) ([]string, error) {
	if raw == "" || raw == "." {
		return nil, nil
	}
	// Request URLs use slash-separated paths on every platform, but a
	// backslash is an ordinary filename character on Unix. Normalize it only
	// on Windows; doing so unconditionally makes a legal Unix name such as
	// `a\b.txt` reopen as the unrelated nested path `a/b.txt`.
	normalized := raw
	if filepath.Separator == '\\' {
		normalized = strings.ReplaceAll(raw, `\`, "/")
	}
	var parts []string
	for _, part := range strings.Split(normalized, "/") {
		switch part {
		case "", ".":
			continue
		case "..":
			return nil, ErrOutsideRoot
		default:
			parts = append(parts, part)
		}
	}
	return parts, nil
}

func sessionWorkspaceAliasAllowed(workspaceRoot, sessionID string) bool {
	clean := filepath.Clean(workspaceRoot)
	parent := filepath.Dir(clean)
	// The local layout is <root>/<session>/workspace. The container-visible
	// layout is /root/智能助手工作空间/<session>. Do not infer an alias merely
	// from a matching basename: project and daemon workspaces may be named after
	// the session while living under an unrelated parent.
	return (filepath.Base(clean) == "workspace" && filepath.Base(parent) == sessionID) ||
		(filepath.Base(clean) == sessionID && filepath.Base(parent) == "智能助手工作空间")
}

func sessionWorkspaceAlias(raw, sessionID string, allowed bool) (string, bool) {
	if !allowed {
		return "", false
	}
	aliasRoot := filepath.ToSlash(filepath.Join("/root", "智能助手工作空间", sessionID))
	candidate := filepath.ToSlash(raw)
	if candidate == aliasRoot {
		return ".", true
	}
	if strings.HasPrefix(candidate, aliasRoot+"/") {
		return strings.TrimPrefix(candidate, aliasRoot+"/"), true
	}
	return "", false
}

func isWindowsAbsolute(raw string) bool {
	return len(raw) >= 3 && ((raw[0] >= 'A' && raw[0] <= 'Z') || (raw[0] >= 'a' && raw[0] <= 'z')) && raw[1] == ':' && (raw[2] == '/' || raw[2] == '\\')
}

func within(path, root string) bool {
	rel, err := filepath.Rel(root, path)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

// ListEntry is the JSON shape returned by GET .../ls.
type ListEntry struct {
	Name      string   `json:"name"`
	Path      string   `json:"path"`
	IsDir     bool     `json:"is_dir"`
	CreatedAt float64  `json:"created_at"`
	Tags      []string `json:"tags"`
}

// List returns the visible immediate children of a workspace directory.
func (r Resolver) List(ctx context.Context, sessionID, rawPath string) ([]ListEntry, error) {
	return r.ListForUser(ctx, "", sessionID, rawPath)
}

// ListForUser lists either the session workspace or the authenticated user's
// /root namespace.  A blank user id deliberately cannot resolve /root.
func (r Resolver) ListForUser(ctx context.Context, userID, sessionID, rawPath string) ([]ListEntry, error) {
	return r.ListForUserWithHidden(ctx, userID, sessionID, rawPath, false)
}

// ListForUserWithHidden optionally includes hidden entries while protecting platform metadata.
func (r Resolver) ListForUserWithHidden(ctx context.Context, userID, sessionID, rawPath string, showHidden bool) ([]ListEntry, error) {
	resolved, err := r.resolveTarget(ctx, userID, sessionID, rawPath)
	if err != nil {
		return nil, err
	}
	defer resolved.pin.Close()
	// Python resolves descendant symlinks for read operations. Keep the
	// resolved target constrained to the already-authoritative root, then use
	// no-follow descriptor traversal beneath that canonical path.
	readPath, err := resolvePinnedReadTarget(resolved.pin, resolved.root, resolved.path)
	if err != nil {
		return nil, err
	}
	if !resolved.userHome {
		if err := rejectProtectedMetadataPath(resolved.root, readPath); err != nil {
			return nil, err
		}
	}
	entries, err := readDirectoryNoFollow(resolved.root, readPath, resolved.pin)
	if err != nil {
		// Python's list endpoint treats both a missing path and an existing
		// non-directory as an empty listing.
		if errors.Is(err, fs.ErrNotExist) || errors.Is(err, ErrNotDirectory) {
			return []ListEntry{}, nil
		}
		return nil, err
	}
	result := make([]ListEntry, 0, len(entries))
	for _, entry := range entries {
		info, infoErr := entry.Info()
		if infoErr != nil {
			continue
		}
		// Name-based hiding happens before resolving a symlink, matching
		// Python's `_should_hide_workspace_entry` and avoiding an unnecessary
		// access decision for dot-prefixed implementation files.
		if (!showHidden && hiddenEntryName(entry.Name())) ||
			(!resolved.userHome && readPath == resolved.root && isProtectedMetadataName(entry.Name())) {
			continue
		}
		mode := info.Mode()
		isSymlink := mode&os.ModeSymlink != 0
		linkedInfo := info
		linkedPath := filepath.Join(readPath, entry.Name())
		displayTarget := linkedPath
		if isSymlink {
			// Python keeps readable links that resolve inside the workspace in
			// the listing (as file-like entries). Resolve the target before
			// exposing it so an escaping link fails closed. A dangling link is
			// the one intentional exception: Python's lstat-based projection
			// keeps it visible instead of aborting the whole directory listing.
			canonical, linkErr := resolvePinnedReadTarget(resolved.pin, resolved.root, linkedPath)
			if linkErr != nil {
				if !errors.Is(linkErr, errDanglingSymlink) {
					return nil, linkErr
				}
				// Keep the lstat metadata and lexical path for the dangling
				// entry. OpenRegular will still reject it as ErrSymlink.
				linkedInfo = info
			} else {
				var statErr error
				linkedInfo, statErr = statResolvedEntry(resolved.root, canonical, resolved.pin)
				if statErr != nil {
					if errors.Is(statErr, fs.ErrNotExist) {
						continue
					}
					return nil, statErr
				}
				if !linkedInfo.Mode().IsDir() && !linkedInfo.Mode().IsRegular() {
					continue
				}
				displayTarget = canonical
			}
		} else if !mode.IsDir() && !mode.IsRegular() {
			// Refuse sockets/FIFOs instead of turning a listing into an unsafe
			// read target.
			continue
		}
		// Python checks the visible entry name first, then follows a symlink
		// for the suffix check (Path.is_file()). Preserve that detail so a
		// visible link named `report.pyc` is hidden just like the Python route.
		if !resolved.userHome && rejectProtectedMetadataPath(resolved.root, displayTarget) != nil {
			continue
		}
		if !showHidden && shouldHide(entry.Name(), info, linkedInfo) {
			continue
		}
		created := fileCreatedAt(info)
		result = append(result, ListEntry{
			Name: entry.Name(), Path: displayEntryPath(resolved.root, displayTarget, resolved.userHome),
			// A symlink is intentionally file-like even when its target is a
			// directory, matching Python's `is_dir() and not is_symlink()`.
			IsDir: mode.IsDir() && !isSymlink, CreatedAt: created,
			Tags: func() []string {
				if mode.IsDir() || (isSymlink && linkedInfo.Mode().IsDir()) {
					return []string{}
				}
				if isSymlink {
					canonical, canonicalErr := resolvePinnedReadTarget(resolved.pin, resolved.root, linkedPath)
					if canonicalErr != nil {
						return []string{}
					}
					return readTags(resolved.root, canonical, resolved.pin)
				}
				return readTags(resolved.root, linkedPath, resolved.pin)
			}(),
		})
	}
	// Python sorts solely by creation time.  Stable sorting keeps the
	// filesystem's deterministic name order for equal timestamps.
	sort.SliceStable(result, func(i, j int) bool { return result[i].CreatedAt < result[j].CreatedAt })
	return result, nil
}

// statResolvedEntry obtains metadata through the same descriptor-relative
// no-follow primitives used for content reads. Calling os.Stat(canonical)
// here would re-follow a path after EvalSymlinks and could observe an
// attacker-controlled replacement outside the root during a concurrent
// rename.
func statResolvedEntry(root, path string, pins ...*PinnedRoot) (os.FileInfo, error) {
	file, fileErr := openRegularNoFollow(root, path, pins...)
	if fileErr == nil {
		info, statErr := file.Stat()
		_ = file.Close()
		if statErr != nil {
			return nil, statErr
		}
		return info, nil
	}
	directory, dirErr := openDirectoryNoFollow(root, path, pins...)
	if dirErr == nil {
		info, statErr := directory.Stat()
		_ = directory.Close()
		if statErr != nil {
			return nil, statErr
		}
		return info, nil
	}
	if errors.Is(fileErr, fs.ErrNotExist) || errors.Is(dirErr, fs.ErrNotExist) {
		return nil, fs.ErrNotExist
	}
	if errors.Is(fileErr, ErrSymlink) || errors.Is(dirErr, ErrSymlink) {
		return nil, ErrSymlink
	}
	if errors.Is(fileErr, ErrNotRegular) && errors.Is(dirErr, ErrNotDirectory) {
		return nil, ErrUnsupported
	}
	return nil, fileErr
}

func displayPath(parent, name string) string {
	parent = filepath.ToSlash(parent)
	if parent == "" || parent == "." {
		return name
	}
	return strings.TrimSuffix(parent, "/") + "/" + name
}

func displayEntryPath(root, path string, userHome bool) string {
	root = filepath.Clean(root)
	path = filepath.Clean(path)
	rel, err := filepath.Rel(root, path)
	if err != nil || rel == "." || !within(path, root) {
		if userHome {
			return "/root"
		}
		return filepath.Base(path)
	}
	display := filepath.ToSlash(rel)
	if userHome {
		return "/root/" + display
	}
	return display
}

func hiddenEntryName(name string) bool {
	if strings.HasPrefix(name, ".") {
		return true
	}
	if _, ok := hiddenDirNames[name]; ok {
		return true
	}
	return false
}

func shouldHide(name string, info, resolvedInfo os.FileInfo) bool {
	if hiddenEntryName(name) {
		return true
	}
	if info != nil && info.Mode()&os.ModeSymlink != 0 {
		info = resolvedInfo
	}
	if info != nil && info.Mode().IsRegular() {
		_, ok := hiddenFileSuffixes[strings.ToLower(filepath.Ext(name))]
		return ok
	}
	return false
}

func readDirectoryNoFollow(root, path string, pins ...*PinnedRoot) ([]os.DirEntry, error) {
	// The platform helper opens all components with no-follow semantics.  Use
	// the descriptor for enumeration so a parent-directory symlink cannot race
	// the lstat check and redirect the listing.
	directory, err := openDirectoryNoFollow(root, path, pins...)
	if err != nil {
		return nil, err
	}
	defer directory.Close()
	infos, err := readDirectoryInfos(directory)
	if err != nil {
		return nil, err
	}
	entries := make([]os.DirEntry, 0, len(infos))
	for _, info := range infos {
		entries = append(entries, fileInfoDirEntry{info})
	}
	return entries, nil
}

type fileInfoDirEntry struct{ os.FileInfo }

func (e fileInfoDirEntry) Type() os.FileMode          { return e.Mode().Type() }
func (e fileInfoDirEntry) Info() (os.FileInfo, error) { return e.FileInfo, nil }

// OpenRegular opens a regular file after checking every existing component.
// The final os.Open is intentionally followed by a descriptor stat: a
// concurrent replacement by a FIFO/symlink cannot turn a safe-looking path
// into a blocking or out-of-root read.
func (r Resolver) OpenRegular(ctx context.Context, sessionID, rawPath string) (*os.File, os.FileInfo, string, error) {
	return r.OpenRegularForUser(ctx, "", sessionID, rawPath)
}

// OpenRegularForUser opens a file in the session workspace or authenticated
// user-home namespace with descriptor-relative no-follow semantics.
func (r Resolver) OpenRegularForUser(ctx context.Context, userID, sessionID, rawPath string) (*os.File, os.FileInfo, string, error) {
	resolved, err := r.resolveTarget(ctx, userID, sessionID, rawPath)
	if err != nil {
		return nil, nil, "", err
	}
	defer resolved.pin.Close()
	readPath, err := resolvePinnedReadTarget(resolved.pin, resolved.root, resolved.path)
	if err != nil {
		return nil, nil, "", err
	}
	if !resolved.userHome {
		if err := rejectProtectedMetadataPath(resolved.root, readPath); err != nil {
			return nil, nil, "", err
		}
	}
	f, err := openRegularNoFollow(resolved.root, readPath, resolved.pin)
	if err != nil {
		return nil, nil, "", err
	}
	info, statErr := f.Stat()
	if statErr != nil {
		_ = f.Close()
		return nil, nil, "", statErr
	}
	if !info.Mode().IsRegular() {
		_ = f.Close()
		return nil, nil, "", ErrNotRegular
	}
	return f, info, readPath, nil
}

// ReadResponseKind determines whether a path should be sent as a native
// binary stream, as UTF-8 text, or as an opaque binary stream.
type ResponseKind int

const (
	ResponseText ResponseKind = iota
	ResponseNative
	ResponseOpaque
)

func responseKind(name string, info os.FileInfo) ResponseKind {
	ext := strings.ToLower(filepath.Ext(name))
	t := mime.TypeByExtension(ext)
	if t == "" {
		t = mediaMIME[ext]
	}
	if strings.HasPrefix(t, "image/") || strings.HasPrefix(t, "video/") || strings.HasPrefix(t, "audio/") || t == "application/pdf" || excelMIME[t] || presentationMIME[t] || excelExt[ext] || presentationExt[ext] {
		return ResponseNative
	}
	return ResponseText
}

// ServeFile writes a file using the semantics of the Python files/serve
// handlers.  It is suitable for an HTTP handler and supports HTTP Range for
// native/opaque files through http.ServeContent.
func (r Resolver) ServeFile(ctx context.Context, sessionID, rawPath string, w http.ResponseWriter, req *http.Request, preserveNativeMIME bool) error {
	return r.ServeFileForUser(ctx, "", sessionID, rawPath, w, req, preserveNativeMIME)
}

// ServeFileForUser serves a file selected in the authenticated namespace.
func (r Resolver) ServeFileForUser(ctx context.Context, userID, sessionID, rawPath string, w http.ResponseWriter, req *http.Request, preserveNativeMIME bool) error {
	f, info, path, err := r.OpenRegularForUser(ctx, userID, sessionID, rawPath)
	if err != nil {
		return err
	}
	defer f.Close()
	name := filepath.Base(path)
	mimeType := contentType(name)
	kind := responseKind(name, info)
	if preserveNativeMIME {
		if mimeType == "" {
			mimeType = "application/octet-stream"
		}
		w.Header().Set("Content-Type", mimeType)
		serveContentWithValidator(w, req, name, info, f)
		return nil
	}
	if kind == ResponseNative {
		if mimeType == "" {
			mimeType = "application/octet-stream"
		}
		w.Header().Set("Content-Type", mimeType)
		w.Header().Set("Cache-Control", "no-cache")
		serveContentWithValidator(w, req, name, info, f)
		return nil
	}
	// Validate the complete stream before committing headers.  This keeps the
	// Python contract for an invalid UTF-8 byte late in a large text file while
	// retaining bounded memory and streaming the successful response.
	if err := validateUTF8(f); err != nil {
		if !errors.Is(err, errInvalidUTF8) {
			return err
		}
		if mimeType == "" {
			mimeType = "application/octet-stream"
		}
		w.Header().Set("Content-Type", mimeType)
		w.Header().Set("Cache-Control", "no-cache")
		// The validator only moved the descriptor offset. Rewind the same
		// descriptor instead of reopening by path; reopening would race a
		// replacement and could pair the old metadata with new content.
		if _, err := f.Seek(0, io.SeekStart); err != nil {
			return err
		}
		serveContentWithValidator(w, req, name, info, f)
		return nil
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	// Reset to the beginning after validation; io.Copy streams and bounds memory.
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return err
	}
	_, err = io.Copy(w, f)
	return err
}

// serveContentWithValidator deliberately does not pass modtime to
// http.ServeContent. Its built-in Last-Modified comparison truncates to whole
// seconds and can return a false 304 after a rapid same-size rewrite. A
// high-resolution ETag retains conditional requests without that stale-file
// window.
func serveContentWithValidator(w http.ResponseWriter, req *http.Request, name string, info os.FileInfo, content io.ReadSeeker) {
	validator := fmt.Sprintf("\"%x-%x-%x\"", info.ModTime().UnixNano(), info.Size(), info.Mode())
	w.Header().Set("ETag", validator)
	if !info.ModTime().IsZero() {
		// Keep the response metadata compatible with FileResponse while the
		// zero modtime passed below disables its lossy IMS precondition check.
		w.Header().Set("Last-Modified", info.ModTime().UTC().Format(http.TimeFormat))
	}
	http.ServeContent(w, req, name, time.Time{}, content)
}

var errInvalidUTF8 = errors.New("invalid UTF-8")

func validateUTF8(file *os.File) error {
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return err
	}
	reader := bufio.NewReaderSize(file, 64*1024)
	for {
		r, size, err := reader.ReadRune()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		if r == utf8.RuneError && size == 1 {
			return errInvalidUTF8
		}
	}
}

// Archive writes a directory archive to a temporary file.  The caller owns
// the returned path and must remove it after serving.  A pre-scan ensures all
// validation errors are returned before an HTTP 200 response is committed.
func (r Resolver) Archive(ctx context.Context, sessionID, rawPath string) (path string, name string, err error) {
	return r.ArchiveForUser(ctx, "", sessionID, rawPath)
}

// ArchiveForUser archives files under the session or authenticated user-home
// root.  The directory descriptor remains open through the pre-scan and ZIP
// creation so a parent replacement cannot redirect the archive walk.
func (r Resolver) ArchiveForUser(ctx context.Context, userID, sessionID, rawPath string) (path string, name string, err error) {
	resolved, err := r.resolveTarget(ctx, userID, sessionID, rawPath)
	if err != nil {
		return "", "", err
	}
	defer resolved.pin.Close()
	// Resolve trusted parent links like Python's follow_leaf=False path
	// resolver, but keep the requested final component no-follow so a symlink
	// passed as the directory itself is still rejected.
	archiveRoot, err := resolvePinnedArchiveDirectory(resolved.pin, resolved.root, resolved.path)
	if err != nil {
		return "", "", err
	}
	if !resolved.userHome {
		if err := rejectProtectedMetadataPath(resolved.root, archiveRoot); err != nil {
			return "", "", err
		}
	}
	directoryHandle, err := openDirectoryNoFollow(resolved.root, archiveRoot, resolved.pin)
	if err != nil {
		return "", "", err
	}
	defer directoryHandle.Close()
	info, err := directoryHandle.Stat()
	if err != nil {
		return "", "", err
	}
	if !info.IsDir() {
		return "", "", ErrNotDirectory
	}
	files, err := collectArchiveFiles(resolved.root, archiveRoot, resolved.pin)
	if err != nil {
		return "", "", err
	}
	tmp, err := os.CreateTemp("", "blade-agent-session-*.zip")
	if err != nil {
		return "", "", err
	}
	tmpPath := tmp.Name()
	defer func() {
		if err != nil {
			_ = tmp.Close()
			_ = os.Remove(tmpPath)
		}
	}()
	if err = tmp.Chmod(0o600); err != nil {
		return "", "", err
	}
	zw := zip.NewWriter(tmp)
	remaining := int64(MaxArchiveBytes)
	for _, item := range files {
		var copied int64
		copied, err = addArchiveFile(zw, resolved.root, item.path, item.relative, item.info.Size(), remaining, resolved.pin)
		if err != nil {
			_ = zw.Close()
			return "", "", err
		}
		remaining -= copied
	}
	if err = zw.Close(); err != nil {
		return "", "", err
	}
	if err = tmp.Close(); err != nil {
		return "", "", err
	}
	return tmpPath, filepath.Base(archiveRoot) + ".zip", nil
}

type archiveFile struct {
	path, relative string
	info           os.FileInfo
}

func collectArchiveFiles(workspaceRoot, root string, pins ...*PinnedRoot) ([]archiveFile, error) {
	result := make([]archiveFile, 0)
	var total int64
	type pendingDirectory struct {
		path, relative string
	}
	pending := []pendingDirectory{{path: root}}
	for len(pending) > 0 {
		last := len(pending) - 1
		current := pending[last]
		pending = pending[:last]
		dir, relative := current.path, current.relative
		directory, err := openDirectoryNoFollow(workspaceRoot, dir, pins...)
		if err != nil {
			return nil, err
		}
		entries, readErr := readDirectoryInfos(directory)
		_ = directory.Close()
		if readErr != nil {
			return nil, readErr
		}
		sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
		for _, entryInfo := range entries {
			name := entryInfo.Name()
			rel := name
			if relative != "" {
				rel = filepath.ToSlash(filepath.Join(relative, name))
			}
			if entryInfo.Mode()&os.ModeSymlink != 0 {
				if _, ignored := archiveIgnoredDirNames[name]; ignored {
					continue
				}
				return nil, ErrSymlink
			}
			if entryInfo.IsDir() {
				if _, ignored := archiveIgnoredDirNames[name]; ignored {
					continue
				}
				// Python's collector uses a LIFO directory stack. Keep that
				// ordering so ZIP entry order is stable and interchangeable.
				pending = append(pending, pendingDirectory{path: filepath.Join(dir, name), relative: rel})
				continue
			}
			if !entryInfo.Mode().IsRegular() {
				return nil, ErrUnsupported
			}
			total += entryInfo.Size()
			if len(result)+1 > MaxArchiveFiles || total > MaxArchiveBytes {
				return nil, ErrArchiveTooLarge
			}
			result = append(result, archiveFile{filepath.Join(dir, name), rel, entryInfo})
		}
	}
	return result, nil
}

var ErrArchiveTooLarge = errors.New("directory is too large to download")

func addArchiveFile(zw *zip.Writer, root, path, relative string, expectedSize, remaining int64, pins ...*PinnedRoot) (int64, error) {
	if remaining < 0 {
		return 0, ErrArchiveTooLarge
	}
	if expectedSize < 0 || expectedSize > remaining {
		return 0, ErrArchiveTooLarge
	}
	// Re-open through the same descriptor-relative no-follow path used by the
	// read endpoint. The pre-scan is intentionally not trusted across a race.
	file, info, err := openArchiveRegular(root, path, pins...)
	if err != nil {
		return 0, err
	}
	defer file.Close()
	if info.Size() > expectedSize || info.Size() > remaining {
		return 0, ErrArchiveTooLarge
	}
	header, err := zip.FileInfoHeader(info)
	if err != nil {
		return 0, err
	}
	header.Name = filepath.ToSlash(relative)
	header.Method = zip.Deflate
	dest, err := zw.CreateHeader(header)
	if err != nil {
		return 0, err
	}
	// Read one byte beyond the scanned size. If a file grows after the
	// metadata pre-scan, the temporary archive is discarded by the caller
	// instead of allowing an unbounded copy to consume disk/CPU.
	limited := io.LimitReader(file, expectedSize+1)
	copied, err := io.Copy(dest, limited)
	if err != nil {
		return copied, err
	}
	if copied > expectedSize || copied > remaining {
		return copied, ErrArchiveTooLarge
	}
	return copied, nil
}

func openArchiveRegular(root, path string, pins ...*PinnedRoot) (*os.File, os.FileInfo, error) {
	file, err := openRegularNoFollow(root, path, pins...)
	if err != nil {
		return nil, nil, err
	}
	info, err := file.Stat()
	if err != nil {
		_ = file.Close()
		return nil, nil, err
	}
	return file, info, nil
}

func contentType(name string) string {
	ext := strings.ToLower(filepath.Ext(name))
	// Keep common user-visible formats deterministic across minimal Linux and
	// macOS images whose mime database differs.
	if t := mediaMIME[ext]; t != "" {
		return t
	}
	if t := mime.TypeByExtension(ext); t != "" {
		return t
	}
	return ""
}

// ContentType returns a stable media type for common workspace formats,
// falling back to the host MIME database for extensions outside the explicit
// map.
func ContentType(name string) string { return contentType(name) }

var mediaMIME = map[string]string{
	".mp4": "video/mp4", ".webm": "video/webm", ".ogv": "video/ogg", ".mov": "video/quicktime", ".m4v": "video/x-m4v", ".mkv": "video/x-matroska", ".avi": "video/x-msvideo", ".wmv": "video/x-ms-wmv", ".flv": "video/x-flv",
	".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".oga": "audio/ogg", ".flac": "audio/flac", ".m4a": "audio/mp4", ".aac": "audio/aac",
	".md": "text/markdown", ".markdown": "text/markdown", ".py": "text/x-python",
	".yaml": "application/yaml", ".yml": "application/yaml", ".heic": "image/heic", ".heif": "image/heif",
	".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".xls": "application/vnd.ms-excel", ".xlsm": "application/vnd.ms-excel.sheet.macroEnabled.12", ".xlsb": "application/vnd.ms-excel.sheet.binary.macroEnabled.12",
	".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation", ".ppt": "application/vnd.ms-powerpoint", ".pptm": "application/vnd.ms-powerpoint.presentation.macroEnabled.12",
}
var excelExt = map[string]bool{".xlsx": true, ".xls": true, ".xlsm": true, ".xlsb": true}
var presentationExt = map[string]bool{".ppt": true, ".pptx": true, ".pptm": true}
var excelMIME = map[string]bool{
	"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": true,
	"application/vnd.ms-excel":                              true,
	"application/vnd.ms-excel.sheet.macroEnabled.12":        true,
	"application/vnd.ms-excel.sheet.binary.macroEnabled.12": true,
}
var presentationMIME = map[string]bool{
	"application/vnd.ms-powerpoint":                                             true,
	"application/vnd.openxmlformats-officedocument.presentationml.presentation": true,
	"application/vnd.ms-powerpoint.presentation.macroEnabled.12":                true,
	"application/vnd.ms-powerpoint.presentation.macroenabled.12":                true,
}

func readTags(root, path string, pins ...*PinnedRoot) []string {
	// Open the target through the descriptor-relative no-follow path before
	// reading metadata. A path-based xattr lookup could follow a symlink that
	// is swapped in after directory enumeration and disclose tags from outside
	// the workspace.
	file, err := openRegularNoFollow(root, path, pins...)
	if err != nil {
		return []string{}
	}
	defer file.Close()
	return readTagsFromFile(file)
}

func readTagsFromFile(file *os.File) []string {
	// xattrs are best-effort, matching Python's behavior on filesystems that
	// do not support them.  Keep parsing strict and bounded to avoid treating
	// arbitrary metadata as an unbounded response field.
	for _, name := range []string{"user.blade_agent.tags", "com.blade-agent.tags"} {
		if data, ok := getXattr(file, name); ok {
			var value any
			// Python's read_file_tags treats malformed JSON/UTF-8 metadata as
			// absent; it must not expose arbitrary xattr bytes as a user tag.
			if !utf8.Valid(data) || json.Unmarshal(data, &value) != nil {
				return []string{}
			}
			return normalizeTags(value)
		}
	}
	return []string{}
}

func normalizeTags(value any) []string {
	var values []any
	switch x := value.(type) {
	case string:
		var decoded any
		if json.Unmarshal([]byte(x), &decoded) != nil {
			values = []any{x}
		} else if decodedValues, ok := decoded.([]any); ok {
			values = decodedValues
		} else {
			values = []any{x}
		}
	case []any:
		values = x
	case []string:
		values = make([]any, 0, len(x))
		for _, tag := range x {
			values = append(values, tag)
		}
	case map[string]any:
		// Python accepts any iterable JSON value; for an object that means its
		// keys. This is unusual metadata but preserving the behavior keeps the
		// projection deterministic.
		keys := make([]string, 0, len(x))
		for key := range x {
			keys = append(keys, key)
		}
		sort.Strings(keys)
		for _, key := range keys {
			values = append(values, key)
		}
	default:
		return []string{}
	}
	result := make([]string, 0, 3)
	seen := map[string]struct{}{}
	for _, raw := range values {
		tag := strings.Join(strings.Fields(tagString(raw)), " ")
		if tag == "" {
			continue
		}
		if runes := []rune(tag); len(runes) > 24 {
			tag = strings.TrimRightFunc(string(runes[:24]), unicode.IsSpace)
		}
		if _, exists := seen[tag]; exists {
			continue
		}
		seen[tag] = struct{}{}
		result = append(result, tag)
		if len(result) == 3 {
			break
		}
	}
	return result
}

func tagString(value any) string {
	switch x := value.(type) {
	case nil:
		return "None"
	case bool:
		if x {
			return "True"
		}
		return "False"
	default:
		return fmt.Sprint(value)
	}
}
