//go:build !linux && !darwin && !windows

package workspace

import "errors"

// Unknown Unix targets do not expose a portable atomic no-replace rename in
// x/sys. Refuse the operation instead of silently reintroducing a TOCTOU
// overwrite primitive.
var errAtomicRenameUnavailable = errors.New("atomic no-replace rename is unavailable")

func renameNoReplaceAt(_ int, _ string, _ int, _ string) error {
	return errAtomicRenameUnavailable
}
