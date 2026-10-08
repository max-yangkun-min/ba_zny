//go:build windows

package daemon

import (
	"context"
	"os"
	"os/exec"
	"testing"
	"time"
)

// TestManagedParentChild is the short-lived child used by the watcher test.
// It is selected through -test.run so the test exercises a real Windows PID
// and process handle rather than a mocked OpenProcess call.
func TestManagedParentChild(t *testing.T) {
	if os.Getenv("BLADE_MANAGED_PARENT_CHILD") != "1" {
		return
	}
	time.Sleep(30 * time.Second)
}

func TestWatchManagedParentStopsAfterParentExit(t *testing.T) {
	child := exec.Command(os.Args[0], "-test.run=TestManagedParentChild")
	child.Env = append(os.Environ(), "BLADE_MANAGED_PARENT_CHILD=1")
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = child.Process.Kill()
		_ = child.Wait()
	}()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go watchManagedParent(ctx, child.Process.Pid, cancel)

	// Give OpenProcess/WaitForSingleObject a chance to attach before the child
	// is terminated; the watcher itself polls at 500ms.
	time.Sleep(100 * time.Millisecond)
	if err := child.Process.Kill(); err != nil {
		t.Fatal(err)
	}

	select {
	case <-ctx.Done():
	case <-time.After(3 * time.Second):
		t.Fatal("managed parent watcher did not stop after parent exit")
	}
}
