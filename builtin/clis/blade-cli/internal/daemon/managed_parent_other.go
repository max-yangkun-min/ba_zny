//go:build !windows

package daemon

import (
	"context"
	"os"
	"syscall"
	"time"
)

func watchManagedParent(ctx context.Context, pid int, cancel context.CancelFunc) {
	ticker := time.NewTicker(500 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done(): return
		case <-ticker.C:
			p, err := os.FindProcess(pid)
			if err != nil || p.Signal(syscall.Signal(0)) != nil { cancel(); return }
		}
	}
}
