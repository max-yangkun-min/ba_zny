//go:build !windows

package workspace

// The mutation helpers in this file intentionally do not use a path based
// syscall after the trusted root has been selected.  A workspace is writable
// by untrusted project code, so a check followed by os.Open/os.Rename is not a
// sufficient boundary: an attacker can replace a checked parent with a
// symlink between the two calls.  Every operation below walks from a root
// descriptor and uses *at(2) operations instead.

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"

	"golang.org/x/sys/unix"
)

var mutationTempCounter uint64

func mutationTempName(prefix string) string {
	sequence := atomic.AddUint64(&mutationTempCounter, 1)
	return fmt.Sprintf(".%s-%d-%d.tmp", prefix, os.Getpid(), sequence)
}

// mutationStaging is a private directory created below the destination
// parent. Keeping incomplete files in this directory means a failed write or
// copy never leaves a partial entry under a user-visible name. The directory
// is opened through the already trusted parent descriptor; its name is never
// resolved through the workspace pathname again.
type mutationStaging struct {
	// parent is borrowed from the mutation operation and remains open until
	// cleanup has attempted to remove name.  Keeping both descriptors live
	// lets cleanup verify the directory identity immediately before the
	// descriptor-relative unlink, instead of reopening a mutable pathname after
	// the staging descriptor has been closed.
	parent *os.File
	dir    *os.File
	name   string
}

// Staging names are private and generated locally, but a workspace process can
// still observe and replace one between two syscalls.  Serialize the short
// create/reclaim critical section for writers in this process; the inode check
// in removeMutationStagingRoot also protects against replacements made by a
// separate process.
var mutationStagingMu sync.Mutex

func newMutationStaging(parent *os.File, prefix string) (*mutationStaging, error) {
	for attempt := 0; attempt < 128; attempt++ {
		name := mutationTempName(prefix)
		mutationStagingMu.Lock()
		if err := unix.Mkdirat(int(parent.Fd()), name, 0o700); err != nil {
			mutationStagingMu.Unlock()
			if errors.Is(err, unix.EEXIST) {
				continue
			}
			return nil, mapMutationOpenError(err, true)
		}
		dir, err := openMutationDirAt(parent, name)
		mutationStagingMu.Unlock()
		if err != nil {
			// Do not remove by name after the open failed: another same-UID
			// workspace writer could have replaced the entry between Mkdirat and
			// this call. Leaving a private, mode-0700 directory for deferred
			// cleanup is safer than deleting an unverified claimant.
			return nil, err
		}
		return &mutationStaging{parent: parent, dir: dir, name: name}, nil
	}
	return nil, os.ErrExist
}

// cleanup removes entries below the private staging descriptor and then
// reclaims the now-empty staging root while its descriptor is still open.  The
// root is removed only when fstat/fstatat prove that the parent entry still
// denotes this exact inode; if another writer replaced the name, cleanup is
// deliberately best-effort and leaves the replacement untouched.
func (s *mutationStaging) cleanup(entry string) {
	if s == nil {
		return
	}
	if s.dir != nil {
		if entry != "" {
			if _, err := mutationStatAt(s.dir, entry); err == nil {
				_ = removeMutationStagingEntry(s.dir, entry)
			}
		}
		if s.parent != nil && s.name != "" {
			// Remove the root before closing its descriptor.  The identity check
			// prevents a pathname replacement observed after staging creation from
			// being deleted by this cleanup.
			_ = removeMutationStagingRoot(s.parent, s.name, s.dir)
		}
		_ = s.dir.Close()
		s.dir = nil
		s.name = ""
	}
}

func removeMutationStagingRoot(parent *os.File, name string, expected *os.File) error {
	if parent == nil || expected == nil || name == "" {
		return nil
	}
	// Do not remove a root that still contains an entry.  This also keeps an
	// unexpected workspace-side insertion private rather than recursively
	// deleting it by name.
	entries, err := expected.Readdirnames(-1)
	if err != nil && !errors.Is(err, io.EOF) {
		return err
	}
	if len(entries) != 0 {
		return unix.ENOTEMPTY
	}
	mutationStagingMu.Lock()
	defer mutationStagingMu.Unlock()
	if !mutationSameDirectoryEntry(parent, name, expected) {
		return unix.ESTALE
	}
	if err := unix.Unlinkat(int(parent.Fd()), name, unix.AT_REMOVEDIR); err != nil {
		if errors.Is(err, unix.ENOENT) {
			return nil
		}
		return mapMutationOpenError(err, true)
	}
	return nil
}

// mutationSameDirectoryEntry performs an inode identity check without
// resolving the final name.  It is intentionally kept in terms of os.FileInfo
// so the same code works on Linux, macOS, and the other supported Unix ports.
func mutationSameDirectoryEntry(parent *os.File, name string, expected *os.File) bool {
	if parent == nil || expected == nil {
		return false
	}
	var want unix.Stat_t
	if err := unix.Fstat(int(expected.Fd()), &want); err != nil {
		return false
	}
	if want.Mode&unix.S_IFMT != unix.S_IFDIR {
		return false
	}
	var got unix.Stat_t
	if err := unix.Fstatat(int(parent.Fd()), name, &got, unix.AT_SYMLINK_NOFOLLOW); err != nil {
		return false
	}
	if got.Mode&unix.S_IFMT != unix.S_IFDIR {
		return false
	}
	return want.Dev == got.Dev && want.Ino == got.Ino
}

// removeMutationStagingEntry is used only below a mode-0700 staging
// directory. It makes nested directories writable before removing them so a
// read-only source tree can still be discarded after a later copy failure or
// after an atomic share exchange. The caller never exposes this directory as
// a user-visible workspace name.
func removeMutationStagingEntry(parent *os.File, name string) error {
	st, err := mutationStatAt(parent, name)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		return err
	}
	return removeMutationStagingEntryStat(parent, name, st)
}

// removeMutationStagingEntryStat removes one staging entry from a caller's
// already captured snapshot. Keeping this separate makes the stat/open race
// explicit and lets recursive callers verify the exact object they intended
// to clean rather than silently re-snapshotting a replacement.
func removeMutationStagingEntryStat(parent *os.File, name string, st unix.Stat_t) error {
	if !mutationIsDir(st) {
		if err := unix.Unlinkat(int(parent.Fd()), name, 0); err != nil && !errors.Is(err, unix.ENOENT) {
			return mapMutationOpenError(err, false)
		}
		return nil
	}
	child, err := openMutationDirAt(parent, name)
	if err != nil {
		return err
	}
	// The initial stat is only a snapshot. Pin the directory descriptor and
	// compare its identity before walking it; otherwise a same-UID writer could
	// replace this predictable staging name between the two calls and make
	// cleanup recursively delete an unrelated tree.
	if !mutationSameStat(st, child) {
		_ = child.Close()
		return unix.ESTALE
	}
	// The staging parent owns this tree. Grant temporary owner permissions so
	// descendants copied from a read-only source can be removed recursively.
	_ = unix.Fchmod(int(child.Fd()), 0o700)
	names, readErr := child.Readdirnames(-1)
	if readErr != nil && !errors.Is(readErr, io.EOF) {
		_ = child.Close()
		return readErr
	}
	for _, childName := range names {
		if childName == "." || childName == ".." || strings.ContainsAny(childName, "/\x00") {
			continue
		}
		childStat, statErr := mutationStatAt(child, childName)
		if statErr != nil {
			if errors.Is(statErr, fs.ErrNotExist) {
				continue
			}
			_ = child.Close()
			return statErr
		}
		if err := removeMutationStagingEntryStat(child, childName, childStat); err != nil && !errors.Is(err, fs.ErrNotExist) {
			_ = child.Close()
			return err
		}
	}
	// Keep the descriptor open through the final identity check and unlink. If
	// the pathname now names a replacement, fail closed and leave it untouched.
	if !mutationSameDirectoryEntry(parent, name, child) {
		_ = child.Close()
		return unix.ESTALE
	}
	if err := unix.Unlinkat(int(parent.Fd()), name, unix.AT_REMOVEDIR); err != nil && !errors.Is(err, unix.ENOENT) {
		_ = child.Close()
		return mapMutationOpenError(err, true)
	}
	closeErr := child.Close()
	if closeErr != nil {
		return closeErr
	}
	return nil
}

const mutationDirFlags = unix.O_RDONLY | unix.O_DIRECTORY | unix.O_NOFOLLOW | unix.O_CLOEXEC | unix.O_NONBLOCK

func absRelativeParts(root, path string) ([]string, string, error) {
	root, err := filepath.Abs(root)
	if err != nil {
		return nil, "", err
	}
	path, err = filepath.Abs(path)
	if err != nil {
		return nil, "", err
	}
	rel, err := filepath.Rel(filepath.Clean(root), filepath.Clean(path))
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return nil, "", ErrOutsideRoot
	}
	if rel == "." || rel == "" {
		return nil, "", nil
	}
	parts := strings.Split(rel, string(filepath.Separator))
	for _, part := range parts {
		if part == "" || part == "." || part == ".." || strings.ContainsAny(part, "/\x00") {
			return nil, "", ErrOutsideRoot
		}
	}
	return parts[:len(parts)-1], parts[len(parts)-1], nil
}

func openMutationRoot(root string, create bool, pins ...*PinnedRoot) (*os.File, error) {
	// A resolver-selected pin is authoritative for the whole operation. Once
	// the descriptor is duplicated, replacing the root pathname cannot redirect
	// any of the descriptor-relative mutations below it.
	if len(pins) > 0 && pins[0] != nil {
		if pins[0].file != nil {
			return dupRootFile(pins[0].file)
		}
		// A nil descriptor denotes a root that was absent when it was pinned.
		// Do not silently reopen an untrusted pathname: read-like operations
		// must remain a clean not-found result, and mutation callers must use the
		// descriptor-relative creation path below only after confirming that the
		// root is still absent. The latter path rejects a newly inserted root
		// symlink before following any component.
		if !create {
			return nil, fs.ErrNotExist
		}
		// Keep using the canonical path captured for the missing root.  In
		// particular, do not fall back to the caller's mutable pathname: a
		// symlink may have been installed there after pinning.  The descriptor
		// walk below creates/reopens each component with O_NOFOLLOW and checks
		// its type before descending.
		root = pins[0].path
		// A missing root is created only through the descriptor walk below. It
		// opens the existing trusted prefix, creates each missing component with
		// mkdirat, and immediately rechecks it with AT_SYMLINK_NOFOLLOW. In
		// particular, a symlink inserted at the final root name is rejected
		// rather than followed. Once the root exists, Resolver pins it and all
		// later mutations use its descriptor directly.
	}
	root, err := filepath.Abs(root)
	if err != nil {
		return nil, err
	}
	root = filepath.Clean(root)
	// Resolve only the already-existing prefix. This handles platforms such as
	// macOS where /var is a system symlink, while newly-created components are
	// still made below a stable descriptor rather than via MkdirAll.
	existing := root
	missing := make([]string, 0, 4)
	for {
		if info, statErr := os.Lstat(existing); statErr == nil {
			// A root selected without an explicit trusted pin must never follow a
			// symlink that appeared after the resolver's initial check. Parent
			// aliases (for example macOS /var) are canonicalized below, but the
			// final root component is part of the workspace trust boundary.
			if filepath.Clean(existing) == filepath.Clean(root) && info.Mode()&os.ModeSymlink != 0 {
				return nil, ErrSymlink
			}
			break
		} else if !errors.Is(statErr, fs.ErrNotExist) {
			return nil, statErr
		}
		parent := filepath.Dir(existing)
		if parent == existing {
			return nil, fs.ErrNotExist
		}
		missing = append([]string{filepath.Base(existing)}, missing...)
		existing = parent
	}
	if len(missing) != 0 && !create {
		return nil, fs.ErrNotExist
	}
	canonical, err := filepath.EvalSymlinks(existing)
	if err != nil {
		return nil, err
	}
	canonical, err = filepath.Abs(canonical)
	if err != nil {
		return nil, err
	}
	fd, err := unix.Open(filepath.Clean(canonical), mutationDirFlags, 0)
	if err != nil {
		return nil, mapMutationOpenError(err, true)
	}
	current := os.NewFile(uintptr(fd), canonical)
	for _, part := range missing {
		if part == "" || part == "." || part == ".." || strings.ContainsAny(part, "/\x00") {
			_ = current.Close()
			return nil, ErrOutsideRoot
		}
		if mkdirErr := unix.Mkdirat(int(current.Fd()), part, 0o777); mkdirErr != nil && !errors.Is(mkdirErr, unix.EEXIST) {
			_ = current.Close()
			return nil, mapMutationOpenError(mkdirErr, true)
		}
		st, statErr := mutationStatAt(current, part)
		if statErr != nil {
			_ = current.Close()
			return nil, statErr
		}
		if mutationType(st) == uint32(unix.S_IFLNK) {
			_ = current.Close()
			return nil, ErrSymlink
		}
		if !mutationIsDir(st) {
			_ = current.Close()
			return nil, ErrNotDirectory
		}
		next, nextErr := openMutationDirAt(current, part)
		_ = current.Close()
		if nextErr != nil {
			return nil, nextErr
		}
		current = next
	}
	return current, nil
}

func openMutationDirAt(parent *os.File, name string) (*os.File, error) {
	fd, err := unix.Openat(int(parent.Fd()), name, mutationDirFlags, 0)
	if err != nil {
		return nil, mapMutationOpenError(err, true)
	}
	return os.NewFile(uintptr(fd), name), nil
}

func mutationStatAt(parent *os.File, name string) (unix.Stat_t, error) {
	var st unix.Stat_t
	err := unix.Fstatat(int(parent.Fd()), name, &st, unix.AT_SYMLINK_NOFOLLOW)
	if err != nil {
		return st, mapMutationOpenError(err, false)
	}
	return st, nil
}

func mutationType(st unix.Stat_t) uint32 {
	return uint32(st.Mode) & uint32(unix.S_IFMT)
}

func mutationIsDir(st unix.Stat_t) bool { return mutationType(st) == uint32(unix.S_IFDIR) }
func mutationIsRegular(st unix.Stat_t) bool {
	return mutationType(st) == uint32(unix.S_IFREG)
}

func mapMutationOpenError(err error, directory bool) error {
	switch {
	case errors.Is(err, unix.ELOOP):
		return ErrSymlink
	case errors.Is(err, unix.EEXIST):
		// Keep the portable sentinel used by the candidate-name retry loops.
		// Returning the raw errno works on Linux but is not consistently matched
		// by errors.Is(err, os.ErrExist) on every Unix target.
		return os.ErrExist
	case directory && errors.Is(err, unix.ENOTDIR):
		return ErrNotDirectory
	case !directory && errors.Is(err, unix.ENOTDIR):
		return ErrNotRegular
	default:
		return err
	}
}

// openMutationDirectory opens (and optionally creates) every component below
// root with O_NOFOLLOW.  It returns the descriptor for the requested dir.
func openMutationDirectory(root, path string, create bool, pins ...*PinnedRoot) (*os.File, error) {
	rootAbs, err := filepath.Abs(root)
	if err != nil {
		return nil, err
	}
	pathAbs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	rootAbs, pathAbs = filepath.Clean(rootAbs), filepath.Clean(pathAbs)
	rel, err := filepath.Rel(rootAbs, pathAbs)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return nil, ErrOutsideRoot
	}
	rootFile, err := openMutationRoot(rootAbs, create, pins...)
	if err != nil {
		return nil, err
	}
	if rel == "." || rel == "" {
		return rootFile, nil
	}
	current := rootFile
	for _, part := range strings.Split(rel, string(filepath.Separator)) {
		if part == "" || part == "." || part == ".." || strings.ContainsAny(part, "/\x00") {
			_ = current.Close()
			return nil, ErrOutsideRoot
		}
		st, statErr := mutationStatAt(current, part)
		if statErr != nil {
			if !create || !errors.Is(statErr, fs.ErrNotExist) {
				_ = current.Close()
				return nil, statErr
			}
			if mkdirErr := unix.Mkdirat(int(current.Fd()), part, 0o777); mkdirErr != nil && !errors.Is(mkdirErr, unix.EEXIST) {
				_ = current.Close()
				return nil, mapMutationOpenError(mkdirErr, true)
			}
			st, statErr = mutationStatAt(current, part)
			if statErr != nil {
				_ = current.Close()
				return nil, statErr
			}
		}
		if mutationType(st) == uint32(unix.S_IFLNK) {
			_ = current.Close()
			return nil, ErrSymlink
		}
		if !mutationIsDir(st) {
			_ = current.Close()
			return nil, ErrNotDirectory
		}
		next, openErr := openMutationDirAt(current, part)
		_ = current.Close()
		if openErr != nil {
			return nil, openErr
		}
		current = next
	}
	return current, nil
}

// openMutationParent opens the parent directory of path, creating missing
// intermediate directories when requested, and returns the final basename.
func openMutationParent(root, path string, create bool, pins ...*PinnedRoot) (*os.File, string, error) {
	parents, name, err := absRelativeParts(root, path)
	if err != nil {
		return nil, "", err
	}
	if name == "" {
		return nil, "", ErrOutsideRoot
	}
	rootAbs, err := filepath.Abs(root)
	if err != nil {
		return nil, "", err
	}
	current, err := openMutationRoot(rootAbs, create, pins...)
	if err != nil {
		return nil, "", err
	}
	for _, part := range parents {
		st, statErr := mutationStatAt(current, part)
		if statErr != nil {
			if !create || !errors.Is(statErr, fs.ErrNotExist) {
				_ = current.Close()
				return nil, "", statErr
			}
			if mkdirErr := unix.Mkdirat(int(current.Fd()), part, 0o777); mkdirErr != nil && !errors.Is(mkdirErr, unix.EEXIST) {
				_ = current.Close()
				return nil, "", mapMutationOpenError(mkdirErr, true)
			}
			st, statErr = mutationStatAt(current, part)
			if statErr != nil {
				_ = current.Close()
				return nil, "", statErr
			}
		}
		if mutationType(st) == uint32(unix.S_IFLNK) {
			_ = current.Close()
			return nil, "", ErrSymlink
		}
		if !mutationIsDir(st) {
			_ = current.Close()
			return nil, "", ErrNotDirectory
		}
		next, openErr := openMutationDirAt(current, part)
		_ = current.Close()
		if openErr != nil {
			return nil, "", openErr
		}
		current = next
	}
	return current, name, nil
}

func secureWriteFile(root, path string, content io.Reader, pins ...*PinnedRoot) error {
	return secureWriteFileMode(root, path, content, true, pins...)
}

// secureWriteFileMode writes through a descriptor-relative private staging
// directory. The final rename is atomic; replace=false uses the platform's
// no-replace primitive so a target created after the initial stat is never
// overwritten.
func secureWriteFileMode(root, path string, content io.Reader, replace bool, pins ...*PinnedRoot) error {
	parent, name, err := openMutationParent(root, path, true, pins...)
	if err != nil {
		return err
	}
	defer parent.Close()
	mode := uint32(0o666)
	preserveMode := false
	var existing *os.File
	if st, statErr := mutationStatAt(parent, name); statErr == nil {
		switch {
		case mutationType(st) == uint32(unix.S_IFLNK):
			return ErrSymlink
		case mutationIsDir(st):
			return ErrNotRegular
		case !mutationIsRegular(st):
			return ErrUnsupported
		default:
			mode = uint32(st.Mode) & 0o7777
			preserveMode = true
			// Replacing a file creates a new inode.  Python's write path
			// truncates the existing inode and therefore keeps the optional
			// upload-provenance xattr; capture it before the atomic rename so the
			// Go replacement has the same observable metadata.
			fd, openErr := unix.Openat(int(parent.Fd()), name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
			if openErr != nil {
				return mapMutationOpenError(openErr, false)
			}
			existing = os.NewFile(uintptr(fd), name)
			defer existing.Close()
		}
	} else if !errors.Is(statErr, fs.ErrNotExist) {
		return statErr
	}
	if !replace {
		// Upload de-duplication relies on a strict no-replace create.  Creating
		// the destination itself through the pinned parent descriptor binds the
		// stream to the inode we own; a temporary pathname followed by linkat
		// could be unlinked and replaced by another workspace writer before the
		// link operation.
		return createMutationFile(parent, name, content)
	}

	staging, err := newMutationStaging(parent, "blade-write")
	if err != nil {
		return err
	}
	const stagingName = "content"
	defer func() {
		staging.cleanup(stagingName)
	}()
	createMode := uint32(0o666)
	if preserveMode {
		// Existing files retain their explicit mode; the temporary inode starts
		// private and receives the source mode below after it is fully created.
		createMode = 0o600
	}
	fd, err := unix.Openat(
		int(staging.dir.Fd()), stagingName,
		unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_CLOEXEC|unix.O_NOFOLLOW,
		createMode,
	)
	if err != nil {
		return mapMutationOpenError(err, false)
	}
	tmp := os.NewFile(uintptr(fd), stagingName)
	defer func() { _ = tmp.Close() }()
	if _, err := io.Copy(tmp, content); err != nil {
		return err
	}
	if existing != nil {
		// A replacement creates a new inode, while Python's write path
		// truncates the existing inode and therefore keeps all extended
		// attributes. Copy them while the staging inode is still owner-writable;
		// applying a source read-only mode first would make Fsetxattr fail for a
		// non-root server user and silently lose metadata.
		if err := copyXattrs(existing, tmp); err != nil {
			return err
		}
	}
	if preserveMode {
		// Set the final source mode only after metadata has been copied. The
		// staging inode starts at 0600 above so xattr writes remain possible even
		// when the source is 0444/0400.
		if err := unix.Fchmod(int(tmp.Fd()), mode); err != nil {
			return err
		}
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := unix.Renameat(int(staging.dir.Fd()), stagingName, int(parent.Fd()), name); err != nil {
		return mapMutationOpenError(err, false)
	}
	// The content entry has been consumed by the publication rename. The private
	// staging root is intentionally retained; cleanup cannot unlink it by name
	// without reopening a TOCTOU race against another workspace writer.
	staging.cleanup("")
	return nil
}

// createMutationFile streams a non-replacing write into a private staging
// directory opened relative to the already-pinned parent. The caller can
// safely retry on os.ErrExist without ever overwriting a file (or following a
// final symlink).
func createMutationFile(parent *os.File, name string, content io.Reader) error {
	// Keep the destination name unpublished while bytes are streamed. The
	// private staging directory is created through the trusted parent
	// descriptor, and the completed entry is committed with an atomic
	// no-replace rename so a concurrent claimant is never overwritten.
	staging, err := newMutationStaging(parent, "blade-upload")
	if err != nil {
		return err
	}
	const stagingName = "content"
	defer func() { staging.cleanup(stagingName) }()
	fd, err := unix.Openat(
		int(staging.dir.Fd()), stagingName,
		unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_CLOEXEC|unix.O_NOFOLLOW,
		// A newly created workspace file follows the process umask, matching
		// os.OpenFile(..., 0666, ...) in the Python implementation.
		0o666,
	)
	if err != nil {
		return mapMutationOpenError(err, false)
	}
	file := os.NewFile(uintptr(fd), stagingName)
	defer func() { _ = file.Close() }()
	if _, statErr := fileStat(file); statErr != nil {
		return statErr
	}
	if _, err := io.Copy(file, content); err != nil {
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	if err := renameNoReplaceAt(int(staging.dir.Fd()), stagingName, int(parent.Fd()), name); err != nil {
		return mapMutationOpenError(err, false)
	}
	staging.cleanup("")
	return nil
}

func secureDelete(root, path string, pins ...*PinnedRoot) error {
	parent, name, err := openMutationParent(root, path, false, pins...)
	if err != nil {
		return err
	}
	defer parent.Close()
	return removeMutationEntry(parent, name)
}

func removeMutationEntry(parent *os.File, name string) error {
	st, err := mutationStatAt(parent, name)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return fs.ErrNotExist
		}
		return err
	}
	if !mutationIsDir(st) {
		if err := unix.Unlinkat(int(parent.Fd()), name, 0); err != nil {
			return mapMutationOpenError(err, false)
		}
		return nil
	}
	return removeMutationDirectory(parent, name, st)
}

// removeMutationDirectory pins the directory before walking its contents.
// The initial fstatat result is only a snapshot; opening by name can observe a
// different directory if a workspace writer replaces the entry in between.
// Compare the opened descriptor with that snapshot before recursively deleting
// anything, and compare it once more immediately before unlinking the parent
// entry. A mismatch fails closed and leaves the replacement untouched.
func removeMutationDirectory(parent *os.File, name string, expected unix.Stat_t) error {
	child, err := openMutationDirAt(parent, name)
	if err != nil {
		return err
	}
	if !mutationSameStat(expected, child) {
		_ = child.Close()
		return unix.ESTALE
	}
	contentsErr := removeMutationDirectoryContents(child)
	if contentsErr != nil {
		_ = child.Close()
		return contentsErr
	}
	// Keep the descriptor open while checking the name. This prevents a
	// replacement that happened during recursive cleanup from being removed by
	// the final path-based unlink.
	if !mutationSameDirectoryEntry(parent, name, child) {
		_ = child.Close()
		return unix.ESTALE
	}
	if err := unix.Unlinkat(int(parent.Fd()), name, unix.AT_REMOVEDIR); err != nil {
		_ = child.Close()
		return mapMutationOpenError(err, true)
	}
	if closeErr := child.Close(); closeErr != nil {
		return closeErr
	}
	return nil
}

func mutationSameStat(expected unix.Stat_t, actual *os.File) bool {
	if actual == nil {
		return false
	}
	got, err := fileStat(actual)
	if err != nil {
		return false
	}
	return mutationType(expected) == mutationType(got) && expected.Dev == got.Dev && expected.Ino == got.Ino
}

func removeMutationDirectoryContents(directory *os.File) error {
	names, err := directory.Readdirnames(-1)
	if err != nil && !errors.Is(err, io.EOF) {
		return err
	}
	for _, name := range names {
		if name == "." || name == ".." || strings.ContainsAny(name, "/\x00") {
			continue
		}
		if err := removeMutationEntry(directory, name); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
	}
	return nil
}

func secureRename(root, path, newName string, pins ...*PinnedRoot) error {
	if !validName(newName) {
		return ErrInvalidName
	}
	parent, name, err := openMutationParent(root, path, false, pins...)
	if err != nil {
		return err
	}
	defer parent.Close()
	st, err := mutationStatAt(parent, name)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return fs.ErrNotExist
		}
		return err
	}
	if mutationType(st) == uint32(unix.S_IFLNK) {
		return ErrSymlink
	}
	if !mutationIsDir(st) && !mutationIsRegular(st) {
		return ErrUnsupported
	}
	if _, targetErr := mutationStatAt(parent, newName); targetErr == nil {
		return os.ErrExist
	} else if !errors.Is(targetErr, fs.ErrNotExist) {
		return targetErr
	}
	if err := renameNoReplaceAt(int(parent.Fd()), name, int(parent.Fd()), newName); err != nil {
		if errors.Is(err, unix.EEXIST) {
			return os.ErrExist
		}
		return mapMutationOpenError(err, false)
	}
	return nil
}

func secureCopy(root, path string, pins ...*PinnedRoot) (string, error) {
	parent, sourceName, err := openMutationParent(root, path, false, pins...)
	if err != nil {
		return "", err
	}
	defer parent.Close()
	st, err := mutationStatAt(parent, sourceName)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return "", fs.ErrNotExist
		}
		return "", err
	}
	if mutationType(st) == uint32(unix.S_IFLNK) {
		return "", ErrSymlink
	}
	if !mutationIsDir(st) && !mutationIsRegular(st) {
		return "", ErrUnsupported
	}
	// Copy the entry exactly once into a private staging directory.
	// Candidate-name probing can race with another writer, but that race must
	// not force a second recursive copy or leave a partial tree under a visible
	// workspace name.
	staging, err := newMutationStaging(parent, "blade-copy")
	if err != nil {
		return "", err
	}
	const stagingName = "entry"
	defer func() { staging.cleanup(stagingName) }()
	if err := copyMutationEntry(parent, sourceName, staging.dir, stagingName, false); err != nil {
		return "", err
	}
	stagingStat, statErr := mutationStatAt(staging.dir, stagingName)
	if statErr != nil {
		return "", statErr
	}
	if mutationType(stagingStat) != mutationType(st) {
		return "", ErrUnsupported
	}
	stem, suffix := splitSuffix(sourceName)
	for index := 1; index <= 10000; index++ {
		candidate := stem + "_copy" + suffix
		if index > 1 {
			candidate = stem + "_copy_" + strconv.Itoa(index) + suffix
		}
		if _, candidateErr := mutationStatAt(parent, candidate); candidateErr == nil {
			continue
		} else if !errors.Is(candidateErr, fs.ErrNotExist) {
			return "", candidateErr
		}
		if err := renameNoReplaceAt(int(staging.dir.Fd()), stagingName, int(parent.Fd()), candidate); err != nil {
			if errors.Is(err, unix.EEXIST) {
				// The candidate was claimed concurrently. The complete copy remains
				// private in staging.dir; try the next candidate without touching the
				// claimant.
				continue
			}
			return "", mapMutationOpenError(err, false)
		}
		staging.cleanup("")
		return filepath.Join(filepath.Dir(path), candidate), nil
	}
	return "", ErrTooManyConflictingFiles
}

func secureShare(sourceRoot, sourcePath, destinationRoot, destinationDir, targetName string, pins ...*PinnedRoot) (string, error) {
	if !validName(targetName) {
		return "", ErrInvalidName
	}
	var sourcePin, destinationPin *PinnedRoot
	if len(pins) > 0 {
		sourcePin = pins[0]
	}
	if len(pins) > 1 {
		destinationPin = pins[1]
	}
	sourceRootAbs, err := filepath.Abs(sourceRoot)
	if err != nil {
		return "", err
	}
	sourcePathAbs, err := filepath.Abs(sourcePath)
	if err != nil {
		return "", err
	}
	sourceRootAbs, sourcePathAbs = filepath.Clean(sourceRootAbs), filepath.Clean(sourcePathAbs)
	if !within(sourcePathAbs, sourceRootAbs) {
		return "", ErrOutsideRoot
	}
	// Open and validate the source before touching an existing share target.
	// Besides preserving the Python endpoint's "missing source" semantics,
	// this prevents a failed share request from deleting a previously shared
	// copy.  Keep the descriptor(s) open through the copy so a concurrent
	// rename cannot redirect the operation to another path.
	var sourceRootFile *os.File
	var sourceParent *os.File
	var sourceName string
	if sourcePathAbs == sourceRootAbs {
		sourceRootFile, err = openMutationRoot(sourceRootAbs, false, sourcePin)
		if err != nil {
			return "", err
		}
		defer sourceRootFile.Close()
		if st, statErr := fileStat(sourceRootFile); statErr != nil {
			return "", statErr
		} else if !mutationIsDir(st) {
			return "", ErrNotDirectory
		}
	} else {
		sourceParent, sourceName, err = openMutationParent(sourceRootAbs, sourcePathAbs, false, sourcePin)
		if err != nil {
			return "", err
		}
		defer sourceParent.Close()
		st, statErr := mutationStatAt(sourceParent, sourceName)
		if statErr != nil {
			return "", statErr
		}
		typeID := mutationType(st)
		if typeID == uint32(unix.S_IFLNK) {
			return "", ErrSymlink
		}
		if typeID != uint32(unix.S_IFDIR) && typeID != uint32(unix.S_IFREG) {
			return "", ErrUnsupported
		}
	}

	destination, err := openMutationDirectory(destinationRoot, destinationDir, true, destinationPin)
	if err != nil {
		return "", err
	}
	defer destination.Close()

	// Build the published copy inside a private, mode-0700 staging directory.
	// The old implementation copied directly under targetName (or moved the
	// old target away first), so a failed copy could expose partial data or
	// delete a concurrent replacement. The staging descriptor stays open until
	// publication and is cleaned without resolving its pathname again.
	staging, err := newMutationStaging(destination, "blade-share")
	if err != nil {
		return "", err
	}
	const stagingName = "entry"
	defer func() { staging.cleanup(stagingName) }()
	if sourcePathAbs == sourceRootAbs {
		err = copyMutationDirectory(sourceRootFile, staging.dir, stagingName, true)
	} else {
		err = copyMutationEntry(sourceParent, sourceName, staging.dir, stagingName, true)
	}
	if err != nil {
		return "", err
	}
	stagingStat, statErr := mutationStatAt(staging.dir, stagingName)
	if statErr != nil {
		return "", statErr
	}
	if mutationType(stagingStat) != uint32(unix.S_IFREG) && mutationType(stagingStat) != uint32(unix.S_IFDIR) {
		return "", ErrUnsupported
	}

	// Publish only after the complete staging copy has succeeded. A missing
	// target uses no-replace rename. For an existing target, ordinary rename
	// handles files and empty directories; non-empty directories use an atomic
	// exchange. If exchange displaces an old target into staging, cleanup below
	// removes it through the still-open private directory descriptor. The staging
	// root itself remains as an empty, hidden directory for safe later reaping.
	_, err = publishShareStaging(staging.dir, destination, stagingName, targetName)
	if err != nil {
		if errors.Is(err, unix.EEXIST) {
			return "", os.ErrExist
		}
		return "", mapMutationOpenError(err, false)
	}
	staging.cleanup(stagingName)
	return filepath.Join(destinationDir, targetName), nil
}

func publishShareStaging(staging, parent *os.File, stagingName, targetName string) (bool, error) {
	for attempt := 0; attempt < 128; attempt++ {
		_, targetErr := mutationStatAt(parent, targetName)
		if errors.Is(targetErr, fs.ErrNotExist) {
			err := renameNoReplaceAt(int(staging.Fd()), stagingName, int(parent.Fd()), targetName)
			if errors.Is(err, unix.EEXIST) {
				// A concurrent writer claimed the target after the stat. Re-read it
				// and use the replacement path below without touching that writer's
				// entry by name.
				continue
			}
			return false, err
		}
		if targetErr != nil {
			return false, targetErr
		}
		if err := unix.Renameat(int(staging.Fd()), stagingName, int(parent.Fd()), targetName); err == nil {
			return false, nil
		} else if exchangeErr := renameExchangeAt(int(staging.Fd()), stagingName, int(parent.Fd()), targetName); exchangeErr == nil {
			return true, nil
		} else {
			return false, err
		}
	}
	return false, os.ErrExist
}

func copyMutationDirectory(source, destination *os.File, destinationName string, share bool) error {
	st, err := fileStat(source)
	if err != nil {
		return err
	}
	if !mutationIsDir(st) {
		return ErrNotDirectory
	}
	// Populate with the platform's normal directory mode even when the source
	// is read-only. Python's copy helpers use Path.mkdir()'s 0777 default and
	// do not copy directory metadata; the process umask determines the result.
	if err := unix.Mkdirat(int(destination.Fd()), destinationName, 0o777); err != nil {
		if errors.Is(err, unix.EEXIST) {
			return os.ErrExist
		}
		return mapMutationOpenError(err, true)
	}
	dst, err := openMutationDirAt(destination, destinationName)
	if err != nil {
		return err
	}
	copyErr := copyMutationDirectoryContents(source, dst, share)
	closeErr := dst.Close()
	if copyErr != nil {
		return copyErr
	}
	if closeErr != nil {
		return closeErr
	}
	return nil
}

func copyMutationDirectoryContents(source, destination *os.File, share bool) error {
	names, err := source.Readdirnames(-1)
	if err != nil && !errors.Is(err, io.EOF) {
		return err
	}
	for _, name := range names {
		if name == "." || name == ".." || strings.ContainsAny(name, "/\x00") {
			continue
		}
		if share && shareExcludedName(name) {
			continue
		}
		if err := copyMutationEntry(source, name, destination, name, share); err != nil {
			if share && (errors.Is(err, ErrSymlink) || errors.Is(err, ErrUnsupported)) {
				continue
			}
			return err
		}
	}
	return nil
}

func fileStat(file *os.File) (unix.Stat_t, error) {
	var st unix.Stat_t
	if err := unix.Fstat(int(file.Fd()), &st); err != nil {
		return st, err
	}
	return st, nil
}

func copyMutationEntry(sourceParent *os.File, sourceName string, destinationParent *os.File, destinationName string, share bool) error {
	st, err := mutationStatAt(sourceParent, sourceName)
	if err != nil {
		return err
	}
	typeID := mutationType(st)
	if typeID == uint32(unix.S_IFLNK) {
		if share {
			return ErrSymlink
		}
		return ErrSymlink
	}
	if typeID == uint32(unix.S_IFDIR) {
		sourceDir, openErr := openMutationDirAt(sourceParent, sourceName)
		if openErr != nil {
			return openErr
		}
		defer sourceDir.Close()
		return copyMutationDirectory(sourceDir, destinationParent, destinationName, share)
	}
	if typeID != uint32(unix.S_IFREG) {
		return ErrUnsupported
	}
	sourceFD, err := unix.Openat(int(sourceParent.Fd()), sourceName, unix.O_RDONLY|unix.O_NONBLOCK|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return mapMutationOpenError(err, false)
	}
	source := os.NewFile(uintptr(sourceFD), sourceName)
	defer source.Close()
	actual, statErr := fileStat(source)
	if statErr != nil {
		return statErr
	}
	if !mutationIsRegular(actual) {
		return ErrUnsupported
	}
	// Keep the staging inode owner-writable until copyFileMetadata has copied
	// xattrs. Applying a read-only source mode at creation time makes
	// Fsetxattr fail for a non-root process; copyFileMetadata applies the final
	// mode after all metadata and timestamps are complete.
	destinationFD, err := unix.Openat(int(destinationParent.Fd()), destinationName, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0o600)
	if err != nil {
		if errors.Is(err, unix.EEXIST) {
			return os.ErrExist
		}
		return mapMutationOpenError(err, false)
	}
	destination := os.NewFile(uintptr(destinationFD), destinationName)
	copyErr := error(nil)
	if _, copyErr = io.Copy(destination, source); copyErr == nil {
		copyErr = copyFileMetadata(source, destination)
	}
	closeErr := destination.Close()
	if copyErr != nil {
		return copyErr
	}
	if closeErr != nil {
		return closeErr
	}
	return nil
}
