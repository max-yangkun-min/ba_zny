package sessionmcp

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Serialize fresh admission, remote execution and state persistence across
// conversations and gateway processes. Reconnect/disconnect still invalidate
// in-flight results immediately through the connection revision CAS.
func (s *Store) LockConnectorDispatch(ctx context.Context, id Identity, source string) (func(), error) {
	prefix, _, ok := strings.Cut(source, "/")
	plugin := strings.TrimPrefix(prefix, "plugin:")
	if !ok || !strings.HasPrefix(prefix, "plugin:") || !ValidConnectorName(plugin) {
		return nil, nil
	}
	digest := sha256.Sum256([]byte(id.UserID + "\x00" + plugin))
	directory := filepath.Join(s.Workspace, ".connector-locks")
	if err := os.MkdirAll(directory, 0700); err != nil {
		return nil, err
	}
	file, err := os.OpenFile(filepath.Join(directory, hex.EncodeToString(digest[:])), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	release := func() { _ = file.Close() }
	for {
		if err := ctx.Err(); err != nil {
			release()
			return nil, err
		}
		locked, err := tryConnectorLock(file)
		if err != nil {
			release()
			return nil, err
		}
		if locked {
			return release, nil
		}
		select {
		case <-ctx.Done():
			release()
			return nil, ctx.Err()
		case <-time.After(20 * time.Millisecond):
		}
	}
}
