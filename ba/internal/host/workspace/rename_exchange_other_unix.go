//go:build !linux && !darwin && !windows

package workspace

import "errors"

func renameExchangeAt(_ int, _ string, _ int, _ string) error {
	return errors.New("atomic exchange rename is unavailable")
}
