//go:build windows

package daemon

import (
	"context"
	"golang.org/x/sys/windows"
)

func watchManagedParent(ctx context.Context, pid int, cancel context.CancelFunc) {
	h, err := windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(pid))
	if err != nil { cancel(); return }
	defer windows.CloseHandle(h)
	for {
		result, _ := windows.WaitForSingleObject(h, 500)
		if result == windows.WAIT_OBJECT_0 { cancel(); return }
		select {
		case <-ctx.Done(): return
		default:
		}
	}
}
