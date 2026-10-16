package sessionmcp

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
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
	var try func() (bool, error)
	var release func()
	var acquired func() bool
	if s.Postgres {
		slot, err := s.reserveConnectorLock(ctx)
		if err != nil {
			return nil, err
		}
		lockCtx, cancelLock := context.WithCancel(context.WithoutCancel(ctx))
		stopRequestCancel := context.AfterFunc(ctx, cancelLock)
		tx, err := s.DB.BeginTx(lockCtx, nil)
		if err != nil {
			stopRequestCancel()
			cancelLock()
			slot()
			return nil, err
		}
		acquired = stopRequestCancel
		release = func() { stopRequestCancel(); _ = tx.Rollback(); cancelLock(); slot() }
		try = func() (bool, error) {
			var locked bool
			err := tx.QueryRowContext(ctx, `SELECT pg_try_advisory_xact_lock($1)`, int64(binary.BigEndian.Uint64(digest[:8]))).Scan(&locked)
			return locked, err
		}
	} else {
		directory := filepath.Join(s.Workspace, ".connector-locks")
		if err := os.MkdirAll(directory, 0700); err != nil {
			return nil, err
		}
		file, err := os.OpenFile(filepath.Join(directory, hex.EncodeToString(digest[:])), os.O_CREATE|os.O_RDWR, 0600)
		if err != nil {
			return nil, err
		}
		release = func() { _ = file.Close() }
		try = func() (bool, error) { return tryConnectorLock(file) }
	}
	for {
		locked, err := try()
		if err != nil {
			release()
			return nil, err
		}
		if locked {
			// After acquisition the lock must outlive request cancellation so
			// bounded state persistence completes under the same serialization.
			if acquired != nil && !acquired() {
				release()
				return nil, ctx.Err()
			}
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

// Each advisory transaction consumes a connection while fresh admission and
// result persistence use the normal query pool. Keep at least one query slot
// free even when all connector keys are distinct or their locks are waiting.
func (s *Store) reserveConnectorLock(ctx context.Context) (func(), error) {
	max := s.DB.Stats().MaxOpenConnections
	if max == 1 {
		return nil, domainError("数据库连接池不足以执行连接器，请至少配置两个连接")
	}
	if max == 0 {
		return func() {}, nil
	}
	s.connectorLockOnce.Do(func() { s.connectorLockSlots = make(chan struct{}, max-1) })
	select {
	case s.connectorLockSlots <- struct{}{}:
		return func() { <-s.connectorLockSlots }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}
