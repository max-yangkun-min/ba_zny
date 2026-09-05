//go:build windows

package sessions

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
)

// windowsStableDirectory keeps an open handle for every directory in the
// session walk. Windows has no openat(2), so reopening a path after a
// preflight Lstat is otherwise vulnerable to a junction/rename race. The
// configured path is only used to re-open the directory for an identity
// check; all accepted children are additionally checked against the final
// path of the original handle.
type windowsStableDirectory struct {
	file           *os.File
	configuredPath string
	finalPath      string
	identity       windowsFileIdentity
}

func openWindowsStableDirectory(path string) (*windowsStableDirectory, error) {
	// The configured root is trusted by the server and may legitimately live
	// below a system alias. Check only the selected leaf here; descendants are
	// checked relative to an already-pinned directory in child/openFile.
	configuredPath, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	// Preserve an extended-length prefix for I/O. It is significant to Win32
	// path parsing (for example, names with trailing dots/spaces); comparison
	// helpers normalize only their temporary copies.
	configuredPath = filepath.Clean(configuredPath)
	info, err := os.Lstat(configuredPath)
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return nil, ErrSymlink
	}
	file, finalPath, identity, err := openWindowsDirectoryUnder(configuredPath, "")
	if err != nil {
		return nil, err
	}
	resolved, err := filepath.EvalSymlinks(configuredPath)
	if err != nil {
		_ = file.Close()
		return nil, err
	}
	resolved = filepath.Clean(normalizeWindowsHandlePath(resolved))
	if !windowsPathsEqual(resolved, finalPath) {
		_ = file.Close()
		return nil, ErrPathChanged
	}
	return &windowsStableDirectory{
		file:           file,
		configuredPath: configuredPath,
		finalPath:      finalPath,
		identity:       identity,
	}, nil
}

func (d *windowsStableDirectory) close() {
	if d != nil && d.file != nil {
		_ = d.file.Close()
		d.file = nil
	}
}

// verify confirms that the path selected by the server still names the same
// directory as the initial handle. A replacement with another directory
// inside the workspace must be rejected just as an external junction is.
func (d *windowsStableDirectory) verify() error {
	if d == nil || d.file == nil {
		return ErrPathChanged
	}
	if err := windowsHandleStable(d.file, d.identity); err != nil {
		return err
	}
	current, finalPath, identity, err := openWindowsDirectoryUnder(d.configuredPath, "")
	if err != nil {
		return ErrPathChanged
	}
	_ = current.Close()
	if !sameWindowsFileID(identity, d.identity) || !windowsPathsEqual(finalPath, d.finalPath) {
		return ErrPathChanged
	}
	return nil
}

func validWindowsChildName(name string) bool {
	return name != "" && name != "." && name != ".." && !strings.ContainsAny(name, `/\\`)
}

func (d *windowsStableDirectory) child(name string) (*windowsStableDirectory, error) {
	if !validWindowsChildName(name) {
		return nil, ErrPathOutsideRoot
	}
	if err := d.verify(); err != nil {
		return nil, err
	}
	if err := rejectWindowsSymlinkComponents(d.configuredPath, name); err != nil {
		return nil, err
	}
	configuredPath := filepath.Join(d.configuredPath, name)
	child, finalPath, identity, err := openWindowsDirectoryUnder(configuredPath, d.finalPath)
	if err != nil {
		return nil, err
	}
	expectedPath := filepath.Join(d.finalPath, name)
	if !windowsPathsEqual(finalPath, expectedPath) {
		_ = child.Close()
		return nil, ErrPathChanged
	}
	if err := d.verify(); err != nil {
		_ = child.Close()
		return nil, err
	}
	return &windowsStableDirectory{
		file:           child,
		configuredPath: configuredPath,
		finalPath:      finalPath,
		identity:       identity,
	}, nil
}

func (d *windowsStableDirectory) openFile(relative string) (*os.File, error) {
	if err := d.verify(); err != nil {
		return nil, err
	}
	if err := rejectWindowsSymlinkComponents(d.configuredPath, relative); err != nil {
		return nil, err
	}
	file, err := openWindowsFileUnder(d.finalPath, relative)
	if err != nil {
		return nil, err
	}
	if err := d.verify(); err != nil {
		_ = file.Close()
		return nil, err
	}
	return file, nil
}

func (d *windowsStableDirectory) listSubagents() ([]string, error) {
	if err := d.verify(); err != nil {
		return nil, err
	}
	const name = subagentsDir
	if err := rejectWindowsSymlinkComponents(d.configuredPath, name); err != nil {
		return nil, err
	}
	configuredPath := filepath.Join(d.configuredPath, name)
	child, finalPath, _, err := openWindowsDirectoryUnder(configuredPath, d.finalPath)
	if err != nil {
		return nil, err
	}
	expectedPath := filepath.Join(d.finalPath, name)
	if !windowsPathsEqual(finalPath, expectedPath) {
		_ = child.Close()
		return nil, ErrPathChanged
	}
	fileNames, readErr := child.Readdirnames(-1)
	closeErr := child.Close()
	if readErr != nil {
		return nil, readErr
	}
	if closeErr != nil {
		return nil, closeErr
	}
	if err := d.verify(); err != nil {
		return nil, err
	}
	return fileNames, nil
}

// readHistoryAt is the Windows counterpart of the Unix descriptor-relative
// walk. Every directory handle remains open until parsing is complete, and
// each path-based re-open is checked against the original handle identity.
func readHistoryAt(workspace, sessionID string) (History, error) {
	return readHistoryAtWithOptions(workspace, sessionID, true)
}

func readHistoryAtWithOptions(workspace, sessionID string, includeSubagents bool) (History, error) {
	if err := rejectWindowsSymlinkComponents(workspace, sessionID); err != nil {
		return History{}, err
	}
	workspaceDir, err := openWindowsStableDirectory(workspace)
	if err != nil {
		return History{}, err
	}
	defer workspaceDir.close()

	sessionDir, err := workspaceDir.child(sessionID)
	if errors.Is(err, os.ErrNotExist) {
		return History{}, os.ErrNotExist
	}
	if err != nil {
		return History{}, err
	}
	defer sessionDir.close()

	// SessionManager's modern-layout predicate requires both directories. A
	// present session missing either one is an indexed legacy session.
	workspaceLayout, err := sessionDir.child("workspace")
	if errors.Is(err, os.ErrNotExist) {
		return History{}, ErrLegacySessionLayout
	}
	if err != nil {
		return History{}, err
	}
	workspaceLayout.close()

	bladeDir, err := sessionDir.child(".blade")
	if errors.Is(err, os.ErrNotExist) {
		return History{}, ErrLegacySessionLayout
	}
	if err != nil {
		return History{}, err
	}
	defer bladeDir.close()

	historyDir, err := bladeDir.child("history")
	if errors.Is(err, os.ErrNotExist) {
		// A modern session can be observed before its first history write.
		return History{Subagents: map[string][]Entry{}}, nil
	}
	if err != nil {
		return History{}, err
	}
	defer historyDir.close()

	return readHistoryWithOpenersWithOptions(historyDir.openFile, historyDir.listSubagents, includeSubagents)
}

func requireWindowsDirectory(root, relative string) error {
	dir, err := openHistoryDirectory(root, relative)
	if err != nil {
		return err
	}
	return dir.Close()
}

func rejectWindowsSymlinkComponents(root, relative string) error {
	rootAbs, err := filepath.Abs(root)
	if err != nil {
		return err
	}
	rootAbs = filepath.Clean(rootAbs)
	info, err := os.Lstat(rootAbs)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return ErrSymlink
	}
	clean := filepath.Clean(relative)
	if filepath.IsAbs(relative) || clean == "." || clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) {
		return ErrPathOutsideRoot
	}
	current := rootAbs
	for _, part := range strings.Split(clean, string(filepath.Separator)) {
		if part == "" || part == "." || part == ".." {
			return ErrPathOutsideRoot
		}
		current = filepath.Join(current, part)
		info, statErr := os.Lstat(current)
		if statErr != nil {
			return statErr
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return ErrSymlink
		}
	}
	return nil
}
