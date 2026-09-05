//go:build !windows

package workspace

func isProtectedMetadataName(name string) bool {
	return name == ".blade"
}
