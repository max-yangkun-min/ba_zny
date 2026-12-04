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

// ValidatePreparedHistory reuses the bytes scanned during admission when the
// locked journal still matches the journal at the current session path.
func (w *Writer) ValidatePreparedHistory(workspace, expected string) error {
	if expected == "" {
		return nil
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.prepareFile != nil {
		root, err := openSessionHistoryRoot(workspace, w.sessionID)
		if err != nil {
			return err
		}
		info, err := root.Stat("session.jsonl")
		_ = root.Close()
		if err == nil && samePreparedFile(info, w.prepareFile) {
			if w.prepareDigest == expected || (expected == "missing" && info.Size() == 0) {
				return nil
			}
			return ErrHistoryChanged
		}
	}
	return ValidatePrepareVersion(workspace, w.sessionID, expected)
}

func samePreparedFile(current, scanned os.FileInfo) bool {
	_, _, currentChange, currentOK := cacheFileSystemIdentity(current)
	_, _, scannedChange, scannedOK := cacheFileSystemIdentity(scanned)
	return currentOK && scannedOK && currentChange == scannedChange &&
		os.SameFile(current, scanned) && current.Size() == scanned.Size() &&
		current.ModTime().Equal(scanned.ModTime())
}
