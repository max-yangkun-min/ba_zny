package sessions

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
)

var ErrHistoryChanged = errors.New("session history changed during preparation")

// ValidatePrepareVersion runs under the history writer's lock at admission.
// Hash bytes, not log_seq alone: resets, rewrites and idless controls matter.
func ValidatePrepareVersion(workspace, sessionID, expected string) error {
	if expected == "" {
		return nil
	}
	root, err := openSessionHistoryRoot(workspace, sessionID)
	if err != nil {
		return err
	}
	defer root.Close()
	file, err := root.Open("session.jsonl")
	if errors.Is(err, os.ErrNotExist) && expected == "missing" {
		return nil
	}
	if err != nil {
		return err
	}
	defer file.Close()
	if info, err := file.Stat(); err == nil && info.Size() == 0 && expected == "missing" {
		// OpenWriter creates an empty journal before running admission checks.
		return nil
	}
	hash := sha256.New()
	if _, err := io.Copy(hash, file); err != nil {
		return err
	}
	if hex.EncodeToString(hash.Sum(nil)) != expected {
		return ErrHistoryChanged
	}
	return nil
}
