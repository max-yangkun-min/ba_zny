//go:build !windows

package workspace

func secureEnsureDirectory(root, path string, pin *PinnedRoot) error {
	directory, err := openMutationDirectory(root, path, true, pin)
	if err != nil {
		return err
	}
	return directory.Close()
}
