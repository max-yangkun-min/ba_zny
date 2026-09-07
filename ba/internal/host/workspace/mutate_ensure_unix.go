//go:build !windows

package workspace

// secureEnsureDirectory creates (or verifies) a directory below a pinned
// workspace root.  It is intentionally implemented in terms of the same
// descriptor-relative walk as the other mutations so an upload cannot create
// an intermediate symlink and then escape the root.
func secureEnsureDirectory(root, path string, pin *PinnedRoot) error {
	directory, err := openMutationDirectory(root, path, true, pin)
	if err != nil {
		return err
	}
	return directory.Close()
}
