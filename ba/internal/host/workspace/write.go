package workspace

import (
	"bytes"
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

func validName(name string) bool {
	name = strings.TrimSpace(name)
	return name != "" && name != "." && name != ".." && !strings.ContainsAny(name, "/\\\x00") && !strings.Contains(name, "..")
}

// These directories are provisioned as part of a user's persistent home and
// are not ordinary workspace entries.  The Python implementation protects
// them from destructive operations; keep the same boundary in the Go
// resolver without resolving the final component (which could be a link).
var protectedUserHomeDirs = map[string]struct{}{
	"文档": {}, "图片": {}, "视频": {}, "音乐": {}, "项目": {}, "数据集": {}, "智能助手工作空间": {},
}

var (
	// ErrInvalidName is returned for a user-controlled single path component
	// that cannot be used as a file name (for example a separator or `..`).
	// Keeping it separate from ErrOutsideRoot lets HTTP callers report malformed
	// input as 400 while retaining 403 for a genuine access-boundary violation.
	ErrInvalidName             = errors.New("invalid workspace name")
	ErrInvalidPath             = errors.New("invalid workspace path")
	ErrRootOperation           = errors.New("workspace root cannot be modified")
	ErrTooManyConflictingFiles = errors.New("too many conflicting files")
)

func rejectSymlinkAncestors(root, p string) error {
	if filepath.Clean(root) == filepath.Clean(p) {
		return nil
	}
	cur := filepath.Dir(p)
	root, _ = filepath.Abs(root)
	for {
		if filepath.Clean(cur) == filepath.Clean(root) {
			return nil
		}
		if !within(cur, root) {
			return ErrOutsideRoot
		}
		st, e := os.Lstat(cur)
		if e != nil {
			if errors.Is(e, fs.ErrNotExist) {
				cur = filepath.Dir(cur)
				continue
			}
			return e
		}
		if st.Mode()&os.ModeSymlink != 0 {
			return ErrSymlink
		}
		if !st.IsDir() {
			return ErrNotDirectory
		}
		cur = filepath.Dir(cur)
	}
}

// resolveMutationTarget keeps the root selected by ResolveForUser together
// with the path.  In particular, /root/... requests use the authenticated
// user's persistent home as their trusted root rather than the session
// workspace root.
func (r Resolver) resolveMutationTarget(ctx context.Context, userID, sessionID, rawPath string) (resolvedPath, error) {
	target, err := r.resolveTarget(ctx, userID, sessionID, rawPath)
	if err != nil {
		return resolvedPath{}, err
	}
	// A nil descriptor is the resolver's explicit snapshot for a root that was
	// absent when it was pinned.  Read paths may keep that snapshot and report a
	// normal not-found result, but mutation paths must not recreate the root by
	// reopening its mutable pathname: an untrusted process can install a
	// symlink/junction there after pinning and redirect the write outside the
	// selected workspace.  Session setup is responsible for provisioning roots
	// before exposing mutation endpoints.
	if target.pin == nil || target.pin.file == nil {
		_ = target.pin.Close()
		return resolvedPath{}, fs.ErrNotExist
	}
	if err := rejectSymlinkAncestors(target.root, target.path); err != nil {
		_ = target.pin.Close()
		return resolvedPath{}, err
	}
	return target, nil
}

func rejectProtectedMutationRoot(target resolvedPath) error {
	if filepath.Clean(target.path) == filepath.Clean(target.root) {
		return ErrRootOperation
	}
	if !target.userHome {
		return nil
	}
	rel, err := filepath.Rel(target.root, target.path)
	if err != nil || rel == "." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || rel == ".." {
		return ErrOutsideRoot
	}
	if filepath.Dir(rel) == "." {
		if _, protected := protectedUserHomeDirs[filepath.Base(rel)]; protected {
			return ErrOutsideRoot
		}
	}
	return nil
}

// EnsureDirectory validates and creates an upload destination using the same
// pinned-root walk as the file mutations. The workspace/user-home root itself
// is a valid destination; only descendants are rejected for destructive
// operations.
func (r Resolver) EnsureDirectory(ctx context.Context, userID, sessionID, rawPath string) error {
	target, err := r.resolveTarget(ctx, userID, sessionID, rawPath)
	if err != nil {
		return err
	}
	defer target.pin.Close()
	// A nil descriptor is the resolver's snapshot for a root that was absent
	// when it was pinned.  EnsureDirectory is a mutation too: allowing the
	// descriptor-relative helper to fall back to the mutable pathname would let
	// a later-created root (or a symlink/junction installed at that name) escape
	// the originally selected workspace.
	if target.pin == nil || target.pin.file == nil {
		return fs.ErrNotExist
	}
	return secureEnsureDirectory(target.root, target.path, target.pin)
}

func (r Resolver) WriteFile(ctx context.Context, userID, sessionID, rawPath string, content []byte) error {
	return r.WriteFileReader(ctx, userID, sessionID, rawPath, bytes.NewReader(content))
}

// WriteFileReader streams a file through an exclusive temporary file before
// atomically replacing the destination. It keeps upload memory bounded.
func (r Resolver) WriteFileReader(ctx context.Context, userID, sessionID, rawPath string, content io.Reader) error {
	return r.writeFileReader(ctx, userID, sessionID, rawPath, content, true)
}

// CreateFileReader is the non-overwriting variant used by uploads.  The
// destination is selected by the caller's de-duplication policy, but the
// final create is still exclusive so a concurrent writer cannot turn an
// upload into an accidental overwrite.
func (r Resolver) CreateFileReader(ctx context.Context, userID, sessionID, rawPath string, content io.Reader) error {
	return r.writeFileReader(ctx, userID, sessionID, rawPath, content, false)
}

// EntryExists reports whether a workspace entry exists without following the
// final component. It is used by upload/copy naming code only as a hint; the
// eventual mutation still uses an atomic exclusive create. Keeping the check
// descriptor-relative avoids turning a symlinked ancestor into a path-based
// read outside the selected root.
func (r Resolver) EntryExists(ctx context.Context, userID, sessionID, rawPath string) (bool, error) {
	target, err := r.resolveTarget(ctx, userID, sessionID, rawPath)
	if err != nil {
		return false, err
	}
	defer target.pin.Close()
	return secureEntryExists(target.root, target.path, target.pin)
}

func (r Resolver) writeFileReader(ctx context.Context, userID, sessionID, rawPath string, content io.Reader, replace bool) error {
	target, err := r.resolveMutationTarget(ctx, userID, sessionID, rawPath)
	if err != nil {
		return err
	}
	defer target.pin.Close()
	if err := rejectProtectedMutationRoot(target); err != nil {
		return err
	}
	if err := secureWriteFileMode(target.root, target.path, content, replace, target.pin); err != nil {
		return err
	}
	r.syncResourceIndex(ctx, target.root, target.path)
	return nil
}

func (r Resolver) Delete(ctx context.Context, userID, sessionID, rawPath string) error {
	target, err := r.resolveMutationTarget(ctx, userID, sessionID, rawPath)
	if err != nil {
		return err
	}
	defer target.pin.Close()
	if err := rejectProtectedMutationRoot(target); err != nil {
		return err
	}
	if err := secureDelete(target.root, target.path, target.pin); err != nil {
		return err
	}
	r.syncResourceIndex(ctx, target.root, target.path)
	return nil
}

func (r Resolver) Rename(ctx context.Context, userID, sessionID, rawPath, newName string) (string, error) {
	if !validName(newName) {
		return "", ErrInvalidName
	}
	// ResolveMutationTarget cleans the filesystem path before opening it. Use
	// the same lexical normalization for the user-visible response so a
	// trailing slash does not make filepath.Dir treat the source directory as
	// the response parent (for example, `foo/` must return `foo_copy`, not
	// `foo/foo_copy`).
	displayPath := filepath.Clean(filepath.FromSlash(rawPath))
	target, err := r.resolveMutationTarget(ctx, userID, sessionID, rawPath)
	if err != nil {
		return "", err
	}
	defer target.pin.Close()
	if err := rejectProtectedMutationRoot(target); err != nil {
		return "", err
	}
	trimmedName := strings.TrimSpace(newName)
	if err := secureRename(target.root, target.path, trimmedName, target.pin); err != nil {
		return "", err
	}
	newPath := filepath.Join(filepath.Dir(target.path), trimmedName)
	r.syncResourceIndex(ctx, target.root, target.path, newPath)
	return filepath.ToSlash(filepath.Join(filepath.Dir(displayPath), trimmedName)), nil
}

func (r Resolver) Copy(ctx context.Context, userID, sessionID, rawPath string) (string, error) {
	// Keep the response parent in sync with the cleaned path used by the
	// descriptor-relative copy. In particular, filepath.Dir("foo/") is
	// "foo" even though the source entry is the root-level `foo`.
	displayPath := filepath.Clean(filepath.FromSlash(rawPath))
	targetInfo, err := r.resolveMutationTarget(ctx, userID, sessionID, rawPath)
	if err != nil {
		return "", err
	}
	defer targetInfo.pin.Close()
	if err := rejectProtectedMutationRoot(targetInfo); err != nil {
		return "", err
	}
	name, err := secureCopy(targetInfo.root, targetInfo.path, targetInfo.pin)
	if err != nil {
		return "", err
	}
	r.syncResourceIndex(ctx, targetInfo.root, name)
	return filepath.ToSlash(filepath.Join(filepath.Dir(displayPath), filepath.Base(name))), nil
}

func (r Resolver) syncResourceIndex(ctx context.Context, root string, paths ...string) {
	if r.SyncResourceIndex == nil || len(paths) == 0 {
		return
	}
	// Index rebuilding is deliberately best effort: a stale generated README
	// must not turn an otherwise successful file mutation into a 500.  The
	// callback has no error return (it may bridge into another runtime), so also
	// contain an implementation panic at this boundary.
	defer func() { _ = recover() }()
	r.SyncResourceIndex(ctx, root, append([]string(nil), paths...))
}

func (r Resolver) Share(ctx context.Context, userID, sessionID, source, linkName, folder string) (string, string, error) {
	// On Unix a backslash is a legal filename character and must remain part
	// of the source path. Windows URL/path semantics use it as a separator, so
	// normalize only on that platform (the upload/share-folder helper already
	// has its own cross-platform normalization rules).
	source = strings.TrimSpace(source)
	if filepath.Separator == '\\' {
		source = strings.ReplaceAll(source, `\`, "/")
	}
	if source == "" || source == "." || shareNamespacePath(source) {
		return "", "", ErrInvalidPath
	}
	sourceTarget, err := r.resolveTarget(ctx, userID, sessionID, source)
	if err != nil {
		return "", "", err
	}
	defer sourceTarget.pin.Close()
	// The share destination is mutated by secureShare (it may create the
	// `.share` directory), so retain the pinned-root mutation guard here.  A
	// source in a valid persistent /root home can otherwise make this request
	// reopen and create a session workspace root that was absent when pinned.
	shareTarget, err := r.resolveMutationTarget(ctx, userID, sessionID, ".share")
	if err != nil {
		return "", "", err
	}
	defer shareTarget.pin.Close()
	cleanFolder := strings.TrimSpace(folder)
	if cleanFolder != "" {
		normalized, ok := normalizeShareFolder(cleanFolder)
		if !ok {
			return "", "", ErrInvalidPath
		}
		cleanFolder = normalized
	}
	linkName = strings.TrimSpace(linkName)
	if linkName == "" {
		linkName = filepath.Base(sourceTarget.path)
	}
	if !validName(linkName) {
		return "", "", ErrInvalidName
	}
	destinationDir := shareTarget.path
	if cleanFolder != "" {
		destinationDir = filepath.Join(destinationDir, filepath.FromSlash(cleanFolder))
	}
	if _, err := secureShare(sourceTarget.root, sourceTarget.path, shareTarget.root, destinationDir, linkName, sourceTarget.pin, shareTarget.pin); err != nil {
		return "", "", err
	}
	return filepath.ToSlash(filepath.Join(".share", cleanFolder, linkName)), filepath.ToSlash(source), nil
}

func shareNamespacePath(raw string) bool {
	normalized := strings.TrimSpace(raw)
	if filepath.Separator == '\\' {
		normalized = strings.ReplaceAll(normalized, `\`, "/")
	}
	parts := strings.Split(normalized, "/")
	for _, part := range parts {
		switch part {
		case "", ".":
			continue
		case ".share":
			return true
		default:
			return false
		}
	}
	return false
}

// SetFileTagsForUser writes optional upload metadata through the already
// validated descriptor-relative path. Unsupported xattrs are intentionally a
// no-op, matching the Python best-effort implementation.
func (r Resolver) SetFileTagsForUser(ctx context.Context, userID, sessionID, rawPath string, tags []string) error {
	target, err := r.resolveMutationTarget(ctx, userID, sessionID, rawPath)
	if err != nil {
		return err
	}
	defer target.pin.Close()
	if err := rejectProtectedMutationRoot(target); err != nil {
		return err
	}
	file, err := openRegularNoFollow(target.root, target.path, target.pin)
	if err != nil {
		return err
	}
	defer file.Close()
	return setTagsOnFile(file, tags)
}

func normalizeShareFolder(raw string) (string, bool) {
	normalized := strings.TrimSpace(strings.ReplaceAll(raw, "\\", "/"))
	if normalized == "" || strings.IndexByte(normalized, 0) >= 0 || strings.HasPrefix(normalized, "/") || isWindowsAbsolute(normalized) {
		return "", false
	}
	parts := strings.Split(normalized, "/")
	clean := make([]string, 0, len(parts))
	for _, part := range parts {
		switch part {
		case "", ".":
			continue
		case "..":
			return "", false
		default:
			clean = append(clean, part)
		}
	}
	if len(clean) == 0 {
		return "", true
	}
	return filepath.ToSlash(filepath.Join(clean...)), true
}

// SplitFilename returns the stem and all suffixes for a filename.  It mirrors
// pathlib.Path.suffixes as used by the Python file routes: leading dots belong
// to a dotfile's stem, while every later dot starts a suffix.  Keeping this in
// the workspace package lets copy and upload naming share exactly one rule.
func SplitFilename(name string) (string, string) {
	name = filepath.Base(filepath.FromSlash(name))
	// Python 3.12's pathlib treats a trailing dot as part of the stem and
	// reports no suffixes (including for names made entirely of dots).
	if strings.HasSuffix(name, ".") {
		return name, ""
	}
	leadingDots := 0
	for leadingDots < len(name) && name[leadingDots] == '.' {
		leadingDots++
	}
	dot := strings.IndexByte(name[leadingDots:], '.')
	if dot < 0 {
		return name, ""
	}
	dot += leadingDots
	return name[:dot], name[dot:]
}

func splitSuffix(name string) (string, string) {
	return SplitFilename(name)
}

func shareExcludedName(name string) bool {
	if strings.HasPrefix(name, ".") {
		return true
	}
	switch name {
	case "node_modules", "dist", "build", "__pycache__", "Thumbs.db":
		return true
	default:
		return false
	}
}
