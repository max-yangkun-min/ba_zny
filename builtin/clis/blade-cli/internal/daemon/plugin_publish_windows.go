//go:build windows

package daemon

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Windows cannot use Python's descriptor-relative os.open API. NtCreateFile
// accepts a RootDirectory handle, so each path component remains bound to the
// previously opened directory even if another process changes names meanwhile.
const pluginPublicationAttempts = 16

var pluginPublicationSequence atomic.Uint64

type windowsFileRenameInformation struct {
	ReplaceIfExists uint32
	RootDirectory   windows.Handle
	FileNameLength  uint32
	FileName        [1]uint16
}

func publishPluginSafely(params publishPluginParams) error {
	boundary, err := openPluginAbsoluteDirectory(params.SessionRoot, true)
	if err != nil {
		return fmt.Errorf("open plugin session root: %w", err)
	}
	defer windows.CloseHandle(boundary)

	stageRoot, err := openPluginDescendantDirectory(boundary, []string{params.Stage, "package"}, false)
	if err != nil {
		return fmt.Errorf("open plugin stage: %w", err)
	}
	defer windows.CloseHandle(stageRoot)

	targetRoot, err := openPluginDescendantDirectory(boundary, []string{"plugins", params.Plugin}, true)
	if err != nil {
		return fmt.Errorf("open plugin target: %w", err)
	}
	defer windows.CloseHandle(targetRoot)

	for _, directory := range params.Directories {
		parts := strings.Split(directory, "/")
		h, err := openPluginDescendantDirectory(targetRoot, parts, true)
		if err != nil {
			return fmt.Errorf("create plugin directory %q: %w", directory, err)
		}
		windows.CloseHandle(h)
	}
	for _, item := range params.Files {
		if err := publishPluginFile(stageRoot, targetRoot, strings.Split(item.Path, "/")); err != nil {
			return fmt.Errorf("publish plugin file %q: %w", item.Path, err)
		}
	}

	markerParent, err := openPluginDescendantDirectory(boundary, []string{"mcp-prepared"}, true)
	if err != nil {
		return fmt.Errorf("open plugin marker directory: %w", err)
	}
	defer windows.CloseHandle(markerParent)
	marker, err := openPluginFile(markerParent, params.Marker, windows.FILE_OPEN_IF, true)
	if err != nil {
		return fmt.Errorf("create plugin publication marker: %w", err)
	}
	return windows.CloseHandle(marker)
}

func publishPluginFile(stageRoot, targetRoot windows.Handle, parts []string) error {
	parentParts, name := parts[:len(parts)-1], parts[len(parts)-1]
	sourceParent, err := openPluginDescendantDirectory(stageRoot, parentParts, false)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(sourceParent)
	source, err := openPluginFile(sourceParent, name, windows.FILE_OPEN, false)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(source)

	targetParent, err := openPluginDescendantDirectory(targetRoot, parentParts, true)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(targetParent)

	for attempt := 0; attempt < pluginPublicationAttempts; attempt++ {
		temporary := fmt.Sprintf(".%s.blade-publish-%d-%d", name, os.Getpid(), pluginPublicationSequence.Add(1))
		destination, err := openPluginFile(targetParent, temporary, windows.FILE_CREATE, true)
		if err != nil {
			if isPluginNameCollision(err) {
				continue // a concurrent publisher happened to choose the same temporary name
			}
			return err
		}
		published := false
		err = copyPluginFile(source, destination)
		if err == nil {
			err = renamePluginFile(destination, targetParent, name)
			published = err == nil
		}
		if !published {
			deletePluginTemporary(destination)
		}
		closeErr := windows.CloseHandle(destination)
		if published {
			return closeErr
		}
		if err != nil {
			// Existing destination is deliberate: user content wins and must never
			// be replaced by a plugin retry.
			if isPluginNameCollision(err) {
				return nil
			}
			return err
		}
		if closeErr != nil {
			return closeErr
		}
	}
	return fmt.Errorf("could not allocate a temporary plugin file")
}

func copyPluginFile(source, destination windows.Handle) error {
	buffer := make([]byte, 64*1024)
	for {
		var read uint32
		err := windows.ReadFile(source, buffer, &read, nil)
		if err != nil && err != windows.ERROR_HANDLE_EOF {
			return err
		}
		for offset := uint32(0); offset < read; {
			var written uint32
			if writeErr := windows.WriteFile(destination, buffer[offset:read], &written, nil); writeErr != nil {
				return writeErr
			}
			if written == 0 {
				return fmt.Errorf("plugin destination accepted no data")
			}
			offset += written
		}
		if err == windows.ERROR_HANDLE_EOF || read == 0 {
			return windows.FlushFileBuffers(destination)
		}
	}
}

func renamePluginFile(file, parent windows.Handle, name string) error {
	name16, err := windows.UTF16FromString(name)
	if err != nil {
		return err
	}
	nameLength := (len(name16) - 1) * 2
	var header windowsFileRenameInformation
	bufferSize := int(unsafe.Offsetof(header.FileName)) + nameLength
	buffer := make([]byte, bufferSize)
	info := (*windowsFileRenameInformation)(unsafe.Pointer(&buffer[0]))
	info.RootDirectory = parent
	info.FileNameLength = uint32(nameLength)
	copy(unsafe.Slice(&info.FileName[0], len(name16)-1), name16[:len(name16)-1])
	var status windows.IO_STATUS_BLOCK
	return windows.NtSetInformationFile(file, &status, &buffer[0], uint32(bufferSize), windows.FileRenameInformation)
}

func deletePluginTemporary(file windows.Handle) {
	// FileDispositionInformation is a single BOOLEAN. The handle includes
	// DELETE access, and deletion is applied when it is closed below.
	var status windows.IO_STATUS_BLOCK
	deleteFile := byte(1)
	_ = windows.NtSetInformationFile(file, &status, &deleteFile, 1, windows.FileDispositionInformation)
}

func isPluginNameCollision(err error) bool {
	if errors.Is(err, windows.ERROR_FILE_EXISTS) || errors.Is(err, windows.ERROR_ALREADY_EXISTS) {
		return true
	}
	var status windows.NTStatus
	return errors.As(err, &status) &&
		(status == windows.STATUS_OBJECT_NAME_COLLISION ||
			status.Errno() == windows.ERROR_FILE_EXISTS || status.Errno() == windows.ERROR_ALREADY_EXISTS)
}

func openPluginAbsoluteDirectory(raw string, writableLast bool) (windows.Handle, error) {
	clean := filepath.Clean(raw)
	volume := filepath.VolumeName(clean)
	if len(volume) != 2 || volume[1] != ':' {
		return 0, fmt.Errorf("plugin publication requires a local drive path")
	}
	rest := strings.TrimPrefix(clean[len(volume):], `\`)
	root, err := openPluginDirectoryByName(0, `\??\`+volume+`\`, false, false)
	if err != nil {
		return 0, err
	}
	parts := strings.FieldsFunc(rest, func(r rune) bool { return r == '\\' })
	for index, part := range parts {
		if part == "" || part == "." {
			continue
		}
		if part == ".." {
			windows.CloseHandle(root)
			return 0, fmt.Errorf("path escapes volume root")
		}
		next, err := openPluginDirectoryByName(root, part, false, writableLast && index == len(parts)-1)
		windows.CloseHandle(root)
		if err != nil {
			return 0, err
		}
		root = next
	}
	return root, nil
}

func openPluginDescendantDirectory(parent windows.Handle, parts []string, create bool) (windows.Handle, error) {
	current := parent
	owned := false
	for _, part := range parts {
		if !safePluginSegment(part) {
			if owned {
				windows.CloseHandle(current)
			}
			return 0, fmt.Errorf("invalid path component")
		}
		next, err := openPluginDirectoryByName(current, part, create, create)
		if owned {
			windows.CloseHandle(current)
		}
		if err != nil {
			return 0, err
		}
		current, owned = next, true
	}
	if !owned {
		var duplicate windows.Handle
		if err := windows.DuplicateHandle(windows.CurrentProcess(), parent, windows.CurrentProcess(), &duplicate, 0, false, windows.DUPLICATE_SAME_ACCESS); err != nil {
			return 0, err
		}
		return duplicate, nil
	}
	return current, nil
}

func openPluginDirectoryByName(parent windows.Handle, name string, create bool, writable bool) (windows.Handle, error) {
	disposition := uint32(windows.FILE_OPEN)
	if create {
		disposition = windows.FILE_OPEN_IF
	}
	access := uint32(windows.FILE_GENERIC_READ)
	if writable {
		access |= windows.FILE_GENERIC_WRITE
	}
	h, err := ntOpenPluginObject(
		parent,
		name,
		access,
		disposition,
		windows.FILE_DIRECTORY_FILE|windows.FILE_OPEN_REPARSE_POINT|windows.FILE_SYNCHRONOUS_IO_NONALERT,
	)
	if err != nil {
		return 0, err
	}
	if err := requirePluginDirectory(h); err != nil {
		windows.CloseHandle(h)
		return 0, err
	}
	return h, nil
}

func openPluginFile(parent windows.Handle, name string, disposition uint32, create bool) (windows.Handle, error) {
	options := uint32(windows.FILE_NON_DIRECTORY_FILE | windows.FILE_OPEN_REPARSE_POINT | windows.FILE_SYNCHRONOUS_IO_NONALERT)
	access := uint32(windows.FILE_GENERIC_READ)
	if create || disposition == windows.FILE_OPEN_IF {
		access = windows.FILE_GENERIC_READ | windows.FILE_GENERIC_WRITE | windows.DELETE
	}
	h, err := ntOpenPluginObject(parent, name, access, disposition, options)
	if err != nil {
		return 0, err
	}
	if err := requirePluginRegularFile(h); err != nil {
		windows.CloseHandle(h)
		return 0, err
	}
	return h, nil
}

func ntOpenPluginObject(parent windows.Handle, name string, access, disposition, options uint32) (windows.Handle, error) {
	objectName, err := windows.NewNTUnicodeString(name)
	if err != nil {
		return 0, err
	}
	attrs := &windows.OBJECT_ATTRIBUTES{
		Length:        uint32(unsafe.Sizeof(windows.OBJECT_ATTRIBUTES{})),
		RootDirectory: parent,
		ObjectName:    objectName,
		Attributes:    windows.OBJ_CASE_INSENSITIVE,
	}
	var handle windows.Handle
	var status windows.IO_STATUS_BLOCK
	err = windows.NtCreateFile(
		&handle,
		access,
		attrs,
		&status,
		nil,
		windows.FILE_ATTRIBUTE_NORMAL,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		disposition,
		options,
		0,
		0,
	)
	if err != nil {
		return 0, err
	}
	return handle, nil
}

func requirePluginDirectory(handle windows.Handle) error {
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &info); err != nil {
		return err
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return fmt.Errorf("plugin publication does not follow reparse points")
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 {
		return fmt.Errorf("plugin publication path component is not a directory")
	}
	return nil
}

func requirePluginRegularFile(handle windows.Handle) error {
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &info); err != nil {
		return err
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return fmt.Errorf("plugin publication file is a reparse point")
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0 {
		return fmt.Errorf("plugin publication file is a directory")
	}
	return nil
}
