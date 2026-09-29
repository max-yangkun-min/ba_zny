//go:build !windows

package sessions

import (
	"errors"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"
)

const directoryOpenFlags = unix.O_RDONLY | unix.O_DIRECTORY | unix.O_NOFOLLOW | unix.O_CLOEXEC

// readHistoryAt walks the workspace/session/.blade/history hierarchy by file
// descriptor. No component is resolved through a path after the walk starts,
// so a session-directory replacement cannot redirect a read outside the
// configured workspace.
func readHistoryAt(workspace, sessionID string) (History, error) {
	return readHistoryAtWithOptions(workspace, sessionID, true)
}

func readHistoryAtWithOptions(workspace, sessionID string, includeSubagents bool) (History, error) {
	historyFD, err := openSessionHistoryDirectory(workspace, sessionID)
	if errors.Is(err, errHistoryNotCreated) {
		return History{Subagents: map[string][]Entry{}}, nil
	}
	if err != nil {
		return History{}, err
	}
	defer unix.Close(historyFD)

	open := func(relative string) (*os.File, error) {
		return openRelativeAt(historyFD, relative)
	}
	listSubagents := func() ([]string, error) {
		dirFD, err := openDirectoryAt(historyFD, subagentsDir)
		if err != nil {
			return nil, err
		}
		file := os.NewFile(uintptr(dirFD), "subagents")
		if file == nil {
			_ = unix.Close(dirFD)
			return nil, os.ErrInvalid
		}
		defer file.Close()
		return file.Readdirnames(-1)
	}
	return readHistoryWithOpenersWithOptions(open, listSubagents, includeSubagents)
}

func readRootEntriesAfterAt(workspace, sessionID string, offset int64, line uint64, identity string) ([]Entry, int64, uint64, string, error) {
	fd, err := openSessionHistoryDirectory(workspace, sessionID)
	if errors.Is(err, errHistoryNotCreated) {
		return nil, 0, 0, "", nil
	}
	if err != nil {
		return nil, 0, 0, "", err
	}
	defer unix.Close(fd)
	return readRootEntriesAfter(func(relative string) (*os.File, error) { return openRelativeAt(fd, relative) }, offset, line, identity)
}

// openSessionHistoryDirectory is shared by history reads and the writer. Every
// untrusted session component is opened relative to the preceding directory.
func openSessionHistoryDirectory(workspace, sessionID string) (int, error) {
	workspaceFD, err := openDirectoryPathNoFollow(workspace)
	if err != nil {
		return -1, err
	}
	defer unix.Close(workspaceFD)

	sessionFD, err := openDirectoryAt(workspaceFD, sessionID)
	if errors.Is(err, os.ErrNotExist) {
		// The session root itself is absent.  This is a normal missing-session
		// lookup (404), not a present session using the retired layout (410).
		return -1, os.ErrNotExist
	}
	if err != nil {
		return -1, err
	}
	defer unix.Close(sessionFD)

	// SessionManager's modern-layout predicate requires both directories. A
	// missing session is distinct from an indexed legacy session: the former is
	// 404, the latter is 410 at the HTTP boundary.
	if err := requireDirectoryAt(sessionFD, "workspace"); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return -1, ErrLegacySessionLayout
		}
		return -1, err
	}
	bladeFD, err := openDirectoryAt(sessionFD, ".blade")
	if errors.Is(err, os.ErrNotExist) {
		return -1, ErrLegacySessionLayout
	}
	if err != nil {
		return -1, err
	}
	defer unix.Close(bladeFD)

	historyFD, err := openDirectoryAt(bladeFD, "history")
	if errors.Is(err, os.ErrNotExist) {
		// A modern session can be observed between index creation and the first
		// history write. Treat it as an empty history, matching ReadHistory's
		// missing session.jsonl behavior.
		return -1, errHistoryNotCreated
	}
	if err != nil {
		return -1, err
	}
	return historyFD, nil
}

func openSessionHistoryRoot(workspace, sessionID string) (*os.Root, error) {
	historyFD, err := openSessionHistoryDirectory(workspace, sessionID)
	if errors.Is(err, errHistoryNotCreated) {
		return nil, os.ErrNotExist
	}
	if err != nil {
		return nil, err
	}
	defer unix.Close(historyFD)

	// os.Root supplies the writer's relative file operations. Check its
	// directory identity against the descriptor-safe walk before using it:
	// the path can change between the walk and OpenRoot.
	root, err := os.OpenRoot(filepath.Join(workspace, sessionID, ".blade", "history"))
	if err != nil {
		return nil, err
	}
	duplicate, err := unix.Dup(historyFD)
	if err != nil {
		root.Close()
		return nil, err
	}
	file := os.NewFile(uintptr(duplicate), "history")
	openedInfo, statErr := root.Stat(".")
	walkedInfo, walkedErr := file.Stat()
	closeErr := file.Close()
	if err := errors.Join(statErr, walkedErr, closeErr); err != nil {
		root.Close()
		return nil, err
	}
	if !os.SameFile(openedInfo, walkedInfo) {
		root.Close()
		return nil, ErrPathChanged
	}
	return root, nil
}

func openDirectoryPathNoFollow(path string) (int, error) {
	if path == "" {
		return -1, ErrPathOutsideRoot
	}
	clean := filepath.Clean(path)
	// The workspace root is selected by the server, rather than by the
	// session-id supplied in the request. Resolve only its parent once so
	// system-owned aliases (for example macOS's /var -> /private/var) do not
	// make a valid workspace unreadable, while the final workspace component
	// remains protected by O_NOFOLLOW. We then walk the canonical path one
	// component at a time; all user-controlled components below this root are
	// opened by openDirectoryAt and never re-resolved.
	absolute, err := filepath.Abs(clean)
	if err != nil {
		return -1, err
	}
	parent, base := filepath.Dir(absolute), filepath.Base(absolute)
	canonicalParent, err := filepath.EvalSymlinks(parent)
	if err != nil {
		return -1, err
	}
	canonical := filepath.Clean(filepath.Join(canonicalParent, base))
	if canonical == string(filepath.Separator) {
		return unix.Open(canonical, directoryOpenFlags, 0)
	}
	fd, err := unix.Open(string(filepath.Separator), directoryOpenFlags, 0)
	if err != nil {
		return -1, err
	}
	relative := strings.TrimPrefix(canonical, string(filepath.Separator))
	for _, part := range strings.Split(relative, string(filepath.Separator)) {
		if part == "" || part == "." || part == ".." {
			_ = unix.Close(fd)
			return -1, ErrPathOutsideRoot
		}
		next, openErr := openDirectoryAt(fd, part)
		_ = unix.Close(fd)
		if openErr != nil {
			return -1, openErr
		}
		fd = next
	}
	return fd, nil
}

func openDirectoryAt(parentFD int, name string) (int, error) {
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, `/\\`) {
		return -1, ErrPathOutsideRoot
	}
	fd, err := unix.Openat(parentFD, name, directoryOpenFlags, 0)
	if err != nil {
		if errors.Is(err, unix.ELOOP) {
			return -1, ErrSymlink
		}
		if errors.Is(err, unix.ENOTDIR) {
			return -1, ErrNotRegular
		}
		return -1, err
	}
	return fd, nil
}

func requireDirectoryAt(parentFD int, name string) error {
	fd, err := openDirectoryAt(parentFD, name)
	if err != nil {
		return err
	}
	return unix.Close(fd)
}

func openRelativeAt(rootFD int, relative string) (*os.File, error) {
	clean := filepath.Clean(relative)
	if filepath.IsAbs(relative) || clean == "." || clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) {
		return nil, ErrPathOutsideRoot
	}
	parts := strings.Split(clean, string(filepath.Separator))
	parentFD := rootFD
	opened := make([]int, 0, len(parts)-1)
	for i, part := range parts {
		if part == "" || part == "." || part == ".." {
			for _, fd := range opened {
				_ = unix.Close(fd)
			}
			return nil, ErrPathOutsideRoot
		}
		if i == len(parts)-1 {
			fd, err := unix.Openat(parentFD, part, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
			for _, openedFD := range opened {
				_ = unix.Close(openedFD)
			}
			if err != nil {
				if errors.Is(err, unix.ELOOP) {
					return nil, ErrSymlink
				}
				return nil, err
			}
			var stat unix.Stat_t
			if err := unix.Fstat(fd, &stat); err != nil {
				_ = unix.Close(fd)
				return nil, err
			}
			if stat.Mode&unix.S_IFMT != unix.S_IFREG {
				_ = unix.Close(fd)
				return nil, ErrNotRegular
			}
			return os.NewFile(uintptr(fd), filepath.Base(clean)), nil
		}
		next, err := openDirectoryAt(parentFD, part)
		if err != nil {
			for _, openedFD := range opened {
				_ = unix.Close(openedFD)
			}
			return nil, err
		}
		opened = append(opened, next)
		parentFD = next
	}
	return nil, ErrPathOutsideRoot
}
