package workspace

import (
	"context"
	"os"
)

// OpenRegularStrict rejects every descendant symlink, including links whose
// target stays in the root. Platform-owned topic assets use this stricter
// boundary; session reads intentionally retain their existing link behavior.
func (r Resolver) OpenRegularStrict(ctx context.Context, userID, sessionID, rawPath string) (*os.File, os.FileInfo, error) {
	target, err := r.resolveTarget(ctx, userID, sessionID, rawPath)
	if err != nil {
		return nil, nil, err
	}
	defer target.pin.Close()
	file, err := openRegularNoFollow(target.root, target.path, target.pin)
	if err != nil {
		return nil, nil, err
	}
	info, err := file.Stat()
	if err != nil {
		file.Close()
		return nil, nil, err
	}
	return file, info, nil
}

// ReadDirectoryStrict returns every entry without following links or hiding
// user filenames. Unlike the session listing it preserves not-found errors.
func (r Resolver) ReadDirectoryStrict(ctx context.Context, userID, sessionID, rawPath string) ([]os.DirEntry, error) {
	target, err := r.resolveTarget(ctx, userID, sessionID, rawPath)
	if err != nil {
		return nil, err
	}
	defer target.pin.Close()
	return readDirectoryNoFollow(target.root, target.path, target.pin)
}

// DeleteFileOrEmptyDirectory never recursively removes a populated directory.
// This is the platform assets API's deletion contract, distinct from workspace
// deletion. The final unlink is descriptor-relative on every platform.
func (r Resolver) DeleteFileOrEmptyDirectory(ctx context.Context, userID, sessionID, rawPath string) error {
	target, err := r.resolveMutationTarget(ctx, userID, sessionID, rawPath)
	if err != nil {
		return err
	}
	defer target.pin.Close()
	if err := rejectProtectedMutationRoot(target); err != nil {
		return err
	}
	return secureDeleteEmpty(target.root, target.path, target.pin)
}

// StatStrict uses the same pinned, descriptor-relative target as file reads.
func (r Resolver) StatStrict(ctx context.Context, userID, sessionID, rawPath string) (os.FileInfo, error) {
	target, err := r.resolveTarget(ctx, userID, sessionID, rawPath)
	if err != nil {
		return nil, err
	}
	defer target.pin.Close()
	return statResolvedEntry(target.root, target.path, target.pin)
}
