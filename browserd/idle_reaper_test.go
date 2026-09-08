package main

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestIdleReaperRecoversOwnedChromeAfterRestart(t *testing.T) {
	oldPIDFile, oldCDPBase := chromePidFile, CDPBase
	oldLastBusy, oldViewers := lastBusy.Load(), viewers.Load()
	oldLastLaunch := lastLaunch
	t.Cleanup(func() {
		chromePidFile, CDPBase = oldPIDFile, oldCDPBase
		lastBusy.Store(oldLastBusy)
		viewers.Store(oldViewers)
		lastLaunch = oldLastLaunch
	})
	chromePidFile = filepath.Join(t.TempDir(), "chrome.pid")
	CDPBase = fakeCDPUnreachable(t)
	proc := spawnFakeChrome(t, cdpPort())
	if ownedChromeRunning() {
		t.Fatal("restart fixture must not retain an in-memory Chrome handle")
	}
	now := time.Now()
	idleSince := now.Add(-idleTimeout - time.Minute).UnixMilli()

	// 外部进程没有归属记录：即便端口相同，也不能回收。
	lastBusy.Store(idleSince)
	idleReaperTick(now)
	if err := proc.Signal(syscall.Signal(0)); err != nil {
		t.Fatalf("unowned process was stopped: %v", err)
	}

	writeChromePidFile(proc.Pid)
	// 重启后的原有 Chrome 正被观看时，继续保留。
	viewers.Store(1)
	lastBusy.Store(idleSince)
	idleReaperTick(now)
	if _, err := os.Stat(chromePidFile); err != nil {
		t.Fatalf("viewer should protect Chrome: %v", err)
	}

	viewers.Store(0)
	lastBusy.Store(idleSince)
	idleReaperTick(now)
	if _, err := os.Stat(chromePidFile); !os.IsNotExist(err) {
		t.Fatalf("idle owned Chrome should enter Shutdown after restart; pid file err=%v", err)
	}
}
