package workspace

import (
	"os"
	"path/filepath"
	"strings"
)

// PinnedRoot is a workspace root selected by a trusted session manager.
//
// The descriptor and canonical path are captured together.  Callers that
// expose a root backed by a writable sandbox must create this value before
// starting the sandbox and return it through TrustedSessionWorkspace or
// TrustedUserHome.  Resolver clones the value for each request and never
// closes the caller-owned descriptor.
//
// A PinnedRoot returned for a missing ordinary root is still useful: its
// descriptor is nil and all descriptor-relative operations remain a clean
// not-found result instead of falling back to an untrusted pathname.
type PinnedRoot struct {
	path   string
	source string
	file   *os.File
}

// OpenTrustedRoot opens and pins an already-authoritative root.  Following a
// root symlink is intentional here; the caller is responsible for selecting
// the path before untrusted workspace code can modify it.  The returned value
// must be closed by its owner after it is no longer used.
func OpenTrustedRoot(path string) (*PinnedRoot, error) {
	return openPinnedRootPlatform(path, true)
}

// Path returns the canonical path captured with the root descriptor.  It is
// intended for diagnostics and for constructing a resolver callback; callers
// should not derive a new trust decision from a mutable pathname.
func (r *PinnedRoot) Path() string {
	if r == nil {
		return ""
	}
	return r.path
}

// Close releases the descriptor owned by the caller.
func (r *PinnedRoot) Close() error {
	if r == nil || r.file == nil {
		return nil
	}
	err := r.file.Close()
	r.file = nil
	return err
}

func (r *PinnedRoot) clone() (*PinnedRoot, error) {
	if r == nil || r.path == "" {
		return nil, ErrSessionMissing
	}
	clone := &PinnedRoot{path: r.path, source: r.source}
	if r.file == nil {
		return clone, nil
	}
	file, err := dupRootFile(r.file)
	if err != nil {
		return nil, err
	}
	clone.file = file
	return clone, nil
}

func pinUntrustedRoot(path string) (*PinnedRoot, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	root, err := openPinnedRootPlatform(filepath.Clean(abs), false)
	if root != nil {
		root.source = filepath.Clean(abs)
	}
	return root, err
}

// OpenRootUnder pins a workspace below a platform-owned anchor without
// following any descendant symlink. The anchor itself is not user-writable.
// Opening the session root this way closes the check/open race in path maps.
func OpenRootUnder(anchor, target string) (*PinnedRoot, error) {
	relative, err := filepath.Rel(anchor, target)
	if err != nil || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) || filepath.IsAbs(relative) {
		return nil, ErrOutsideRoot
	}
	pin, err := pinUntrustedRoot(anchor)
	if err != nil {
		return nil, err
	}
	defer pin.Close()
	canonical := filepath.Join(pin.Path(), relative)
	file, err := openDirectoryNoFollow(pin.Path(), canonical, pin)
	if err != nil {
		return nil, err
	}
	return &PinnedRoot{path: canonical, source: canonical, file: file}, nil
}
