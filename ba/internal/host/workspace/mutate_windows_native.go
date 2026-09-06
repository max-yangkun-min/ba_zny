//go:build windows

package workspace

// Windows mutation code uses native NT handle-relative operations throughout.
// A lexical check followed by os.OpenFile/os.Rename is not a security boundary
// on a writable workspace: a checked parent can be replaced with a junction
// before the path operation runs. NtCreateFile with RootDirectory and
// NtSetInformationFile with a relative FILE_RENAME_INFORMATION keep every
// operation below the directory handle captured by the resolver.

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"unsafe"

	"golang.org/x/sys/windows"
)

var windowsMutationTempCounter uint64

const (
	mutationDirectoryAccess = windows.FILE_GENERIC_READ | windows.FILE_GENERIC_WRITE | windows.DELETE
	mutationEntryAccess     = windows.FILE_GENERIC_READ | windows.DELETE
	mutationReadAccess      = windows.FILE_GENERIC_READ
	mutationWriteAccess     = windows.FILE_GENERIC_READ | windows.FILE_GENERIC_WRITE | windows.DELETE
	mutationSyncOptions     = windows.FILE_SYNCHRONOUS_IO_NONALERT
)

type windowsFileRenameInformation struct {
	ReplaceIfExists uint32
	RootDirectory   windows.Handle
	FileNameLength  uint32
	FileName        [1]uint16
}

type windowsFileDispositionInformationEx struct {
	Flags uint32
}

type windowsFileDispositionInformation struct {
	DeleteFile uint8
}

func windowsMutationTempName(prefix string) string {
	sequence := atomic.AddUint64(&windowsMutationTempCounter, 1)
	return fmt.Sprintf(".%s-%d-%d.tmp", prefix, os.Getpid(), sequence)
}

func firstPinned(pins []*PinnedRoot) *PinnedRoot {
	if len(pins) == 0 {
		return nil
	}
	return pins[0]
}

// mapWindowsMutationError converts native status/DOS errors to stable package
// sentinels. In particular, callers can retry ErrExist without treating a
// reparse-point rejection as a missing file.
func mapWindowsMutationError(err error) error {
	if err == nil {
		return nil
	}
	var status windows.NTStatus
	if errors.As(err, &status) {
		switch status {
		case windows.STATUS_OBJECT_NAME_NOT_FOUND, windows.STATUS_OBJECT_PATH_NOT_FOUND:
			return fs.ErrNotExist
		case windows.STATUS_OBJECT_NAME_COLLISION:
			return os.ErrExist
		case windows.STATUS_REPARSE,
			windows.STATUS_STOPPED_ON_SYMLINK,
			windows.STATUS_IO_REPARSE_TAG_INVALID,
			windows.STATUS_IO_REPARSE_TAG_MISMATCH,
			windows.STATUS_IO_REPARSE_DATA_INVALID,
			windows.STATUS_IO_REPARSE_TAG_NOT_HANDLED,
			windows.STATUS_REPARSE_POINT_NOT_RESOLVED,
			windows.STATUS_DIRECTORY_IS_A_REPARSE_POINT,
			windows.STATUS_REPARSE_POINT_ENCOUNTERED:
			return ErrSymlink
		case windows.STATUS_NOT_A_DIRECTORY:
			return ErrNotDirectory
		case windows.STATUS_FILE_IS_A_DIRECTORY:
			return ErrNotRegular
		}
		err = status.Errno()
	}
	switch {
	case errors.Is(err, windows.ERROR_FILE_NOT_FOUND), errors.Is(err, windows.ERROR_PATH_NOT_FOUND):
		return fs.ErrNotExist
	case errors.Is(err, windows.ERROR_ALREADY_EXISTS), errors.Is(err, windows.ERROR_FILE_EXISTS):
		return os.ErrExist
	case errors.Is(err, windows.ERROR_CANT_ACCESS_FILE),
		errors.Is(err, windows.ERROR_INVALID_REPARSE_DATA),
		errors.Is(err, windows.ERROR_REPARSE_TAG_INVALID):
		return ErrSymlink
	case errors.Is(err, windows.ERROR_DIRECTORY):
		return ErrNotDirectory
	default:
		return err
	}
}

func validWindowsMutationComponent(name string) bool {
	return name != "" && name != "." && name != ".." && !strings.ContainsAny(name, "/\\\x00")
}

// mutationRelativeParts computes components only. It never resolves or
// touches the filesystem; the handle walk below performs the authoritative
// lookup and mutation.
func mutationRelativeParts(root, path string, pin *PinnedRoot) ([]string, error) {
	rootAbs, err := filepath.Abs(root)
	if err != nil {
		return nil, err
	}
	pathAbs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	rootAbs, pathAbs = filepath.Clean(rootAbs), filepath.Clean(pathAbs)
	bases := []string{rootAbs}
	if pin != nil && pin.path != "" && filepath.Clean(pin.path) != rootAbs {
		bases = append(bases, filepath.Clean(pin.path))
	}
	var rel string
	for _, base := range bases {
		candidate, relErr := filepath.Rel(base, pathAbs)
		if relErr == nil && candidate != ".." && !strings.HasPrefix(candidate, ".."+string(filepath.Separator)) {
			rel = filepath.Clean(candidate)
			break
		}
	}
	if rel == "" {
		return nil, ErrOutsideRoot
	}
	if rel == "." {
		return nil, nil
	}
	parts := strings.Split(rel, string(filepath.Separator))
	for _, part := range parts {
		if !validWindowsMutationComponent(part) {
			return nil, ErrOutsideRoot
		}
	}
	return parts, nil
}

// These path helpers remain for package-local compatibility. They are purely
// lexical and intentionally do not call MkdirAll/Lstat/Open/Rename/Remove.
func windowsMutationPath(root, path string, createParent bool, pins ...*PinnedRoot) (string, error) {
	return windowsMutationPathOptions(root, path, createParent, false, false, pins...)
}

func windowsMutationPathOptions(root, path string, _ bool, _ bool, allowRoot bool, pins ...*PinnedRoot) (string, error) {
	parts, err := mutationRelativeParts(root, path, firstPinned(pins))
	if err != nil {
		return "", err
	}
	if len(parts) == 0 && !allowRoot {
		return "", ErrOutsideRoot
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	return filepath.Clean(abs), nil
}

func verifyWindowsWithinPinned(root, path string, pins ...*PinnedRoot) error {
	_, err := mutationRelativeParts(root, path, firstPinned(pins))
	return err
}

func verifyWindowsWithin(root, path string) error {
	_, err := mutationRelativeParts(root, path, nil)
	return err
}

// Reopening pin.path here would recreate the junction race. The only check
// needed by mutation code is that the already-open root is not itself a
// reparse point.
func verifyWindowsMutationRoot(pin *PinnedRoot) error {
	if pin == nil || pin.file == nil {
		return nil
	}
	return rejectWindowsReparse(pin.file)
}

// ntOpenRelative opens one child with RootDirectory set to a directory handle.
// Ordinary operations set OBJ_DONT_REPARSE. Deletion may open the final
// reparse point itself, but it still never traverses a pathname ancestor.
func ntOpenRelative(parent *os.File, name string, access, disposition, options uint32, allowFinalReparse bool) (*os.File, error) {
	if parent == nil || !validWindowsMutationComponent(name) {
		return nil, ErrOutsideRoot
	}
	objectName, err := windows.NewNTUnicodeString(name)
	if err != nil {
		return nil, err
	}
	attributes := uint32(windows.OBJ_CASE_INSENSITIVE)
	options |= windows.FILE_OPEN_FOR_BACKUP_INTENT
	if allowFinalReparse {
		// Deletion must open the final reparse point itself so that the
		// disposition applies to the link/junction entry, never to its target.
		// Do not combine this with OBJ_DONT_REPARSE: the native API gives those
		// flags different (and filesystem-dependent) meanings.
		options |= windows.FILE_OPEN_REPARSE_POINT
	} else {
		// For every read/create/rename path, reject a reparse point before it
		// can be returned as a usable handle.  RootDirectory already pins the
		// parent, so this also covers the final component without following it.
		attributes |= windows.OBJ_DONT_REPARSE
	}
	oa := &windows.OBJECT_ATTRIBUTES{
		Length:        uint32(unsafe.Sizeof(windows.OBJECT_ATTRIBUTES{})),
		RootDirectory: windows.Handle(parent.Fd()),
		ObjectName:    objectName,
		Attributes:    attributes,
	}
	var handle windows.Handle
	var iosb windows.IO_STATUS_BLOCK
	var allocationSize int64
	status := windows.NtCreateFile(
		&handle,
		access,
		oa,
		&iosb,
		&allocationSize,
		0,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		disposition,
		options,
		0,
		0,
	)
	if status != nil {
		return nil, mapWindowsMutationError(status)
	}
	return os.NewFile(uintptr(handle), name), nil
}

func openMutationRoot(root string, _ bool, pins ...*PinnedRoot) (*os.File, error) {
	return openWindowsRootWithAccess(root, mutationDirectoryAccess, pins...)
}

func openReadRoot(root string, pins ...*PinnedRoot) (*os.File, error) {
	return openWindowsRootWithAccess(root, mutationReadAccess, pins...)
}

// openWindowsRootRelative opens an independent file object for the directory
// represented by parent.  An empty NT name means "the RootDirectory itself"
// (the same convention used by Go's Windows Openat implementation for '.').
// Unlike DuplicateHandle, this does not share the directory enumeration
// position with the resolver's long-lived pin.  The parent handle remains the
// only trust anchor; no mutable pathname is reopened.
func openWindowsRootRelative(parent *os.File, access uint32) (*os.File, error) {
	if parent == nil {
		return nil, fs.ErrNotExist
	}
	objectName, err := windows.NewNTUnicodeString("")
	if err != nil {
		return nil, err
	}
	oa := &windows.OBJECT_ATTRIBUTES{
		Length:        uint32(unsafe.Sizeof(windows.OBJECT_ATTRIBUTES{})),
		RootDirectory: windows.Handle(parent.Fd()),
		ObjectName:    objectName,
		Attributes:    windows.OBJ_CASE_INSENSITIVE | windows.OBJ_DONT_REPARSE,
	}
	var handle windows.Handle
	var iosb windows.IO_STATUS_BLOCK
	var allocationSize int64
	status := windows.NtCreateFile(
		&handle,
		access,
		oa,
		&iosb,
		&allocationSize,
		0,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		windows.FILE_OPEN,
		windows.FILE_DIRECTORY_FILE|windows.FILE_OPEN_FOR_BACKUP_INTENT|windows.FILE_SYNCHRONOUS_IO_NONALERT,
		0,
		0,
	)
	if status != nil {
		return nil, mapWindowsMutationError(status)
	}
	opened := os.NewFile(uintptr(handle), parent.Name())
	if err := rejectWindowsReparse(opened); err != nil {
		_ = opened.Close()
		return nil, err
	}
	return opened, nil
}

func openWindowsRootWithAccess(root string, access uint32, pins ...*PinnedRoot) (*os.File, error) {
	pin, cleanup, err := windowsRootPin(root, pins...)
	if err != nil {
		return nil, err
	}
	defer cleanup()
	if pin == nil || pin.file == nil {
		// Reopening a missing root by pathname would reintroduce the exact race
		// this backend prevents. Session setup must provision roots first.
		return nil, fs.ErrNotExist
	}
	if err := verifyWindowsMutationRoot(pin); err != nil {
		return nil, err
	}
	return openWindowsRootRelative(pin.file, access)
}

func openMutationParent(root, path string, create bool, pins ...*PinnedRoot) (*os.File, string, error) {
	parts, err := mutationRelativeParts(root, path, firstPinned(pins))
	if err != nil {
		return nil, "", err
	}
	if len(parts) == 0 {
		return nil, "", ErrOutsideRoot
	}
	name := parts[len(parts)-1]
	current, err := openMutationRoot(root, create, pins...)
	if err != nil {
		return nil, "", err
	}
	for _, part := range parts[:len(parts)-1] {
		disposition := uint32(windows.FILE_OPEN)
		if create {
			disposition = windows.FILE_OPEN_IF
		}
		child, openErr := ntOpenRelative(current, part, mutationDirectoryAccess, disposition,
			windows.FILE_DIRECTORY_FILE|mutationSyncOptions, false)
		if openErr != nil {
			_ = current.Close()
			return nil, "", openErr
		}
		if err := rejectWindowsReparse(child); err != nil {
			_ = child.Close()
			_ = current.Close()
			return nil, "", err
		}
		info, statErr := child.Stat()
		if statErr != nil {
			_ = child.Close()
			_ = current.Close()
			return nil, "", statErr
		}
		if !info.IsDir() {
			_ = child.Close()
			_ = current.Close()
			return nil, "", ErrNotDirectory
		}
		_ = current.Close()
		current = child
	}
	return current, name, nil
}

func openMutationDirectory(root, path string, create bool, pins ...*PinnedRoot) (*os.File, error) {
	parts, err := mutationRelativeParts(root, path, firstPinned(pins))
	if err != nil {
		return nil, err
	}
	current, err := openMutationRoot(root, create, pins...)
	if err != nil {
		return nil, err
	}
	for _, part := range parts {
		disposition := uint32(windows.FILE_OPEN)
		if create {
			disposition = windows.FILE_OPEN_IF
		}
		child, openErr := ntOpenRelative(current, part, mutationDirectoryAccess, disposition,
			windows.FILE_DIRECTORY_FILE|mutationSyncOptions, false)
		if openErr != nil {
			_ = current.Close()
			return nil, openErr
		}
		if err := rejectWindowsReparse(child); err != nil {
			_ = child.Close()
			_ = current.Close()
			return nil, err
		}
		info, statErr := child.Stat()
		if statErr != nil {
			_ = child.Close()
			_ = current.Close()
			return nil, statErr
		}
		if !info.IsDir() {
			_ = child.Close()
			_ = current.Close()
			return nil, ErrNotDirectory
		}
		_ = current.Close()
		current = child
	}
	return current, nil
}

func openEntryWithAccess(parent *os.File, name string, access uint32, allowFinalReparse bool) (*os.File, os.FileInfo, error) {
	entry, err := ntOpenRelative(parent, name, access, windows.FILE_OPEN, mutationSyncOptions, allowFinalReparse)
	if err != nil {
		return nil, nil, err
	}
	info, statErr := entry.Stat()
	if statErr != nil {
		_ = entry.Close()
		return nil, nil, statErr
	}
	return entry, info, nil
}

func openMutationEntry(parent *os.File, name string, allowFinalReparse bool) (*os.File, os.FileInfo, error) {
	return openEntryWithAccess(parent, name, mutationEntryAccess, allowFinalReparse)
}

func openReadEntry(parent *os.File, name string, allowFinalReparse bool) (*os.File, os.FileInfo, error) {
	return openEntryWithAccess(parent, name, mutationReadAccess, allowFinalReparse)
}

func createMutationFile(parent *os.File, name string) (*os.File, error) {
	return ntOpenRelative(parent, name, mutationWriteAccess, windows.FILE_CREATE,
		windows.FILE_NON_DIRECTORY_FILE|mutationSyncOptions, false)
}

func createMutationDirectory(parent *os.File, name string) (*os.File, error) {
	return ntOpenRelative(parent, name, mutationDirectoryAccess, windows.FILE_CREATE,
		windows.FILE_DIRECTORY_FILE|mutationSyncOptions, false)
}

func createWindowsTempFile(parent *os.File, prefix string) (*os.File, string, error) {
	for attempt := 0; attempt < 128; attempt++ {
		name := windowsMutationTempName(prefix)
		file, err := createMutationFile(parent, name)
		if err == nil {
			return file, name, nil
		}
		if !errors.Is(err, os.ErrExist) {
			return nil, "", err
		}
	}
	return nil, "", os.ErrExist
}

func createWindowsTempDirectory(parent *os.File, prefix string) (*os.File, string, error) {
	for attempt := 0; attempt < 128; attempt++ {
		name := windowsMutationTempName(prefix)
		directory, err := createMutationDirectory(parent, name)
		if err == nil {
			return directory, name, nil
		}
		if !errors.Is(err, os.ErrExist) {
			return nil, "", err
		}
	}
	return nil, "", os.ErrExist
}

func renameMutationHandle(file, parent *os.File, name string, replace bool) error {
	if file == nil || parent == nil || !validWindowsMutationComponent(name) {
		return ErrOutsideRoot
	}
	utf16Name, err := windows.UTF16FromString(name)
	if err != nil {
		return err
	}
	nameLength := (len(utf16Name) - 1) * 2
	headerLength := int(unsafe.Offsetof(windowsFileRenameInformation{}.FileName))
	buffer := make([]byte, headerLength+nameLength)
	info := (*windowsFileRenameInformation)(unsafe.Pointer(&buffer[0]))
	if replace {
		info.ReplaceIfExists = 1
	}
	info.RootDirectory = windows.Handle(parent.Fd())
	info.FileNameLength = uint32(nameLength)
	copy(unsafe.Slice(&info.FileName[0], nameLength/2), utf16Name[:len(utf16Name)-1])
	var iosb windows.IO_STATUS_BLOCK
	status := windows.NtSetInformationFile(windows.Handle(file.Fd()), &iosb, &buffer[0],
		uint32(len(buffer)), windows.FileRenameInformation)
	return mapWindowsMutationError(status)
}

func markWindowsDelete(file *os.File) error {
	if file == nil {
		return ErrOutsideRoot
	}
	ex := windowsFileDispositionInformationEx{
		Flags: windows.FILE_DISPOSITION_DELETE | windows.FILE_DISPOSITION_IGNORE_READONLY_ATTRIBUTE,
	}
	var iosb windows.IO_STATUS_BLOCK
	status := windows.NtSetInformationFile(windows.Handle(file.Fd()), &iosb,
		(*byte)(unsafe.Pointer(&ex)), uint32(unsafe.Sizeof(ex)), windows.FileDispositionInformationEx)
	if status == nil {
		return nil
	}
	legacy := windowsFileDispositionInformation{DeleteFile: 1}
	legacyStatus := windows.NtSetInformationFile(windows.Handle(file.Fd()), &iosb,
		(*byte)(unsafe.Pointer(&legacy)), uint32(unsafe.Sizeof(legacy)), windows.FileDispositionInformation)
	if legacyStatus == nil {
		return nil
	}
	return mapWindowsMutationError(status)
}

func isWindowsReparseHandle(file *os.File) (bool, error) {
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(windows.Handle(file.Fd()), &info); err != nil {
		return false, err
	}
	return info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0, nil
}

// deleteWindowsHandle recursively deletes the object represented by file.
// It never consults the object's old pathname, so rollback cannot delete a
// replacement that won that pathname race.
func deleteWindowsHandle(file *os.File) error {
	reparse, err := isWindowsReparseHandle(file)
	if err != nil {
		return err
	}
	if !reparse {
		info, statErr := file.Stat()
		if statErr != nil {
			return statErr
		}
		if info.IsDir() {
			names, readErr := file.Readdirnames(-1)
			if readErr != nil && !errors.Is(readErr, io.EOF) {
				return readErr
			}
			for _, name := range names {
				if !validWindowsMutationComponent(name) {
					continue
				}
				child, _, openErr := openMutationEntry(file, name, true)
				if errors.Is(openErr, fs.ErrNotExist) {
					continue
				}
				if openErr != nil {
					return openErr
				}
				childErr := deleteWindowsHandle(child)
				closeErr := child.Close()
				if childErr != nil {
					return childErr
				}
				if closeErr != nil {
					return closeErr
				}
			}
		}
	}
	return markWindowsDelete(file)
}

func openAndDeleteWindowsChild(parent *os.File, name string) error {
	child, _, err := openMutationEntry(parent, name, true)
	if errors.Is(err, fs.ErrNotExist) {
		return fs.ErrNotExist
	}
	if err != nil {
		return err
	}
	deleteErr := deleteWindowsHandle(child)
	closeErr := child.Close()
	if deleteErr != nil {
		return deleteErr
	}
	return closeErr
}

// discardWindowsHandle removes an object that this operation owns (typically
// a private staging or backup entry) and then closes its handle.  Cleanup is
// deliberately identity-based: callers must pass the handle they created or
// moved, never reconstruct a pathname that another writer may have reused.
func discardWindowsHandle(file *os.File) {
	if file == nil {
		return
	}
	_ = deleteWindowsHandle(file)
	_ = file.Close()
}

func secureWriteFile(root, path string, content io.Reader, pins ...*PinnedRoot) error {
	return secureWriteFileMode(root, path, content, true, pins...)
}

// secureWriteFileMode stages bytes under a private name and publishes the
// completed handle with a relative rename. Readers therefore never observe a
// partially streamed upload, and a junction replacement cannot redirect the
// write between validation and publication.
func secureWriteFileMode(root, path string, content io.Reader, replace bool, pins ...*PinnedRoot) error {
	parent, name, err := openMutationParent(root, path, true, pins...)
	if err != nil {
		return err
	}
	defer parent.Close()
	if name == "" {
		return ErrRootOperation
	}

	var existing *os.File
	if opened, info, openErr := openMutationEntry(parent, name, false); openErr == nil {
		existing = opened
		defer existing.Close()
		reparse, reparseErr := isWindowsReparseHandle(existing)
		if reparseErr != nil {
			return reparseErr
		}
		if reparse {
			return ErrSymlink
		}
		if info.IsDir() {
			return ErrNotRegular
		}
		if !info.Mode().IsRegular() {
			return ErrUnsupported
		}
		if !replace {
			return os.ErrExist
		}
	} else if !errors.Is(openErr, fs.ErrNotExist) {
		return openErr
	}

	staged, _, err := createWindowsTempFile(parent, "blade-write")
	if err != nil {
		return err
	}
	committed := false
	defer func() {
		if !committed {
			_ = deleteWindowsHandle(staged)
		}
		_ = staged.Close()
	}()
	if _, err := io.Copy(staged, content); err != nil {
		return err
	}
	if existing != nil {
		if err := copyFileMetadata(existing, staged); err != nil {
			return err
		}
	}
	if err := staged.Sync(); err != nil {
		return err
	}
	if err := renameMutationHandle(staged, parent, name, replace); err != nil {
		return err
	}
	committed = true
	return nil
}

func secureCreateFile(root, path string, content io.Reader, pins ...*PinnedRoot) error {
	return secureWriteFileMode(root, path, content, false, pins...)
}

func secureDelete(root, path string, pins ...*PinnedRoot) error {
	parent, name, err := openMutationParent(root, path, false, pins...)
	if err != nil {
		return err
	}
	defer parent.Close()
	return openAndDeleteWindowsChild(parent, name)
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
	source, info, err := openMutationEntry(parent, name, false)
	if err != nil {
		return err
	}
	defer source.Close()
	reparse, err := isWindowsReparseHandle(source)
	if err != nil {
		return err
	}
	if reparse {
		return ErrSymlink
	}
	if !info.IsDir() && !info.Mode().IsRegular() {
		return ErrUnsupported
	}
	if target, _, targetErr := openMutationEntry(parent, newName, false); targetErr == nil {
		_ = target.Close()
		return os.ErrExist
	} else if !errors.Is(targetErr, fs.ErrNotExist) {
		return targetErr
	}
	return renameMutationHandle(source, parent, newName, false)
}

// stageWindowsEntry copies one selected source object into an unused child
// name and returns its open handle. Any failure deletes the object through the
// handle, never by its mutable pathname.
func stageWindowsEntry(source *os.File, destination *os.File, name string, share bool) (*os.File, error) {
	if source == nil || destination == nil || !validWindowsMutationComponent(name) {
		return nil, ErrOutsideRoot
	}
	reparse, err := isWindowsReparseHandle(source)
	if err != nil {
		return nil, err
	}
	if reparse {
		return nil, ErrSymlink
	}
	info, err := source.Stat()
	if err != nil {
		return nil, err
	}
	if info.IsDir() {
		return stageWindowsDirectory(source, destination, name, share)
	}
	if !info.Mode().IsRegular() {
		return nil, ErrUnsupported
	}
	return stageWindowsRegularFile(source, destination, name)
}

func stageWindowsRegularFile(source, destination *os.File, name string) (*os.File, error) {
	staged, err := createMutationFile(destination, name)
	if err != nil {
		return nil, err
	}
	keep := false
	defer func() {
		if !keep {
			_ = deleteWindowsHandle(staged)
			_ = staged.Close()
		}
	}()
	if _, err := source.Seek(0, io.SeekStart); err != nil {
		return nil, err
	}
	if _, err := io.Copy(staged, source); err != nil {
		return nil, err
	}
	if err := copyFileMetadata(source, staged); err != nil {
		return nil, err
	}
	if err := staged.Sync(); err != nil {
		return nil, err
	}
	keep = true
	return staged, nil
}

func stageWindowsDirectory(source, destination *os.File, name string, share bool) (*os.File, error) {
	staged, err := createMutationDirectory(destination, name)
	if err != nil {
		return nil, err
	}
	keep := false
	defer func() {
		if !keep {
			_ = deleteWindowsHandle(staged)
			_ = staged.Close()
		}
	}()
	names, err := source.Readdirnames(-1)
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, err
	}
	for _, childName := range names {
		if !validWindowsMutationComponent(childName) {
			continue
		}
		if share && shareExcludedName(childName) {
			continue
		}
		child, _, openErr := openReadEntry(source, childName, false)
		if share && (errors.Is(openErr, ErrSymlink) || errors.Is(openErr, ErrUnsupported)) {
			// Reparse points and other unsupported entries are intentionally
			// omitted from a share.  Opening with OBJ_DONT_REPARSE makes this
			// decision before any target can be followed.
			continue
		}
		if errors.Is(openErr, fs.ErrNotExist) {
			continue
		}
		if openErr != nil {
			return nil, openErr
		}
		childStage, childErr := stageWindowsEntry(child, staged, childName, share)
		_ = child.Close()
		if childErr != nil {
			if share && (errors.Is(childErr, ErrSymlink) || errors.Is(childErr, ErrUnsupported)) {
				continue
			}
			return nil, childErr
		}
		_ = childStage.Close()
	}
	// The Python workspace tree helpers create destination directories with
	// their normal writable mode and copy metadata only for regular files.
	// Keep that behavior here; applying the source directory's read-only bit
	// would make a copied tree unexpectedly immutable.
	keep = true
	return staged, nil
}

func openWindowsSource(root, path string, pin *PinnedRoot) (*os.File, error) {
	parts, err := mutationRelativeParts(root, path, pin)
	if err != nil {
		return nil, err
	}
	current, err := openReadRoot(root, pin)
	if err != nil {
		return nil, err
	}
	if len(parts) == 0 {
		return current, nil
	}
	for _, part := range parts[:len(parts)-1] {
		child, _, openErr := openReadEntry(current, part, false)
		_ = current.Close()
		if openErr != nil {
			return nil, openErr
		}
		if info, statErr := child.Stat(); statErr != nil || !info.IsDir() {
			_ = child.Close()
			if statErr != nil {
				return nil, statErr
			}
			return nil, ErrNotDirectory
		}
		current = child
	}
	entry, _, openErr := openReadEntry(current, parts[len(parts)-1], false)
	_ = current.Close()
	return entry, openErr
}

func secureCopy(root, path string, pins ...*PinnedRoot) (string, error) {
	source, err := openWindowsSource(root, path, firstPinned(pins))
	if err != nil {
		return "", err
	}
	defer source.Close()
	reparse, err := isWindowsReparseHandle(source)
	if err != nil {
		return "", err
	}
	if reparse {
		return "", ErrSymlink
	}
	info, err := source.Stat()
	if err != nil {
		return "", err
	}
	if !info.IsDir() && !info.Mode().IsRegular() {
		return "", ErrUnsupported
	}
	parts, err := mutationRelativeParts(root, path, firstPinned(pins))
	if err != nil || len(parts) == 0 {
		return "", ErrOutsideRoot
	}
	sourceName := parts[len(parts)-1]
	stem, suffix := splitSuffix(sourceName)
	parent, _, err := openMutationParent(root, path, false, pins...)
	if err != nil {
		return "", err
	}
	defer parent.Close()

	// Materialize the source exactly once.  Apart from avoiding repeated I/O
	// when the usual _copy name is occupied, this is required for directories:
	// Readdirnames advances the source handle and a second recursive copy would
	// otherwise see EOF and publish an empty tree.  A no-replace rename can try
	// as many candidate names as necessary while the staged handle remains
	// private and complete.
	var stage *os.File
	for attempt := 0; attempt < 128; attempt++ {
		stageName := windowsMutationTempName("blade-copy")
		stage, err = stageWindowsEntry(source, parent, stageName, false)
		if errors.Is(err, os.ErrExist) {
			continue
		}
		if err != nil {
			return "", err
		}
		break
	}
	if stage == nil {
		return "", os.ErrExist
	}
	committed := false
	defer func() {
		if !committed {
			_ = deleteWindowsHandle(stage)
		}
		_ = stage.Close()
	}()
	for index := 1; index <= 10000; index++ {
		candidate := stem + "_copy" + suffix
		if index > 1 {
			candidate = stem + "_copy_" + strconv.Itoa(index) + suffix
		}
		if renameErr := renameMutationHandle(stage, parent, candidate, false); renameErr != nil {
			if errors.Is(renameErr, os.ErrExist) {
				continue
			}
			return "", renameErr
		}
		committed = true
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
	source, err := openWindowsSource(sourceRoot, sourcePath, sourcePin)
	if err != nil {
		return "", err
	}
	defer source.Close()
	reparse, err := isWindowsReparseHandle(source)
	if err != nil {
		return "", err
	}
	if reparse {
		return "", ErrSymlink
	}
	info, err := source.Stat()
	if err != nil {
		return "", err
	}
	if !info.IsDir() && !info.Mode().IsRegular() {
		return "", ErrUnsupported
	}

	destination, err := openMutationDirectory(destinationRoot, destinationDir, true, destinationPin)
	if err != nil {
		return "", err
	}
	defer destination.Close()
	stageName := windowsMutationTempName("blade-share")
	stage, err := stageWindowsEntry(source, destination, stageName, true)
	if err != nil {
		return "", err
	}
	if err := publishWindowsStage(destination, stage, targetName); err != nil {
		_ = deleteWindowsHandle(stage)
		_ = stage.Close()
		return "", err
	}
	_ = stage.Close()
	return filepath.Join(destinationDir, targetName), nil
}

// publishWindowsStage commits a complete staged object under targetName.
// Existing targets are moved to a private backup by their own handle first;
// cleanup/rollback therefore remains identity-based even if names race.
func publishWindowsStage(parent *os.File, stage *os.File, targetName string) error {
	for attempt := 0; attempt < 128; attempt++ {
		if err := renameMutationHandle(stage, parent, targetName, false); err == nil {
			return nil
		} else if !errors.Is(err, os.ErrExist) {
			return err
		}
		old, _, err := openMutationEntry(parent, targetName, false)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return err
		}
		if reparse, reparseErr := isWindowsReparseHandle(old); reparseErr != nil {
			_ = old.Close()
			return reparseErr
		} else if reparse {
			_ = old.Close()
			return ErrSymlink
		}
		backupName := windowsMutationTempName("blade-share-old")
		if err := renameMutationHandle(old, parent, backupName, false); err != nil {
			_ = old.Close()
			if errors.Is(err, os.ErrExist) {
				continue
			}
			return err
		}
		if err := renameMutationHandle(stage, parent, targetName, false); err != nil {
			// Restore only by the old object handle. If another creator occupied
			// targetName, rename-no-replace leaves that creator untouched.
			restoreErr := renameMutationHandle(old, parent, targetName, false)
			if restoreErr != nil {
				if errors.Is(restoreErr, os.ErrExist) {
					// A concurrent publisher owns targetName now. The old share
					// is no longer the visible value, so it is safe to discard
					// this operation's private backup by handle. Never remove
					// targetName: it belongs to the concurrent publisher.
					discardWindowsHandle(old)
				} else {
					// The old object is still the one moved to backupName. Keep
					// that backup rather than deleting the only surviving copy
					// after a transient restore failure (for example, sharing
					// violation or a full volume). Closing the handle leaves the
					// hidden backup recoverable and does not risk another name.
					_ = old.Close()
					return fmt.Errorf("%w (previous share restore failed: %v)", err, restoreErr)
				}
			} else {
				_ = old.Close()
			}
			if errors.Is(err, os.ErrExist) {
				continue
			}
			return err
		}
		discardWindowsHandle(old)
		return nil
	}
	return os.ErrExist
}
