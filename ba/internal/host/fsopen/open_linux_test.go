//go:build linux

package fsopen

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// leasedFile creates a file whose write lease stands in for the NFS write
// delegation a sandbox holds after writing it.
func leasedFile(t *testing.T) (dir *os.File, holder *os.File) {
	t.Helper()
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "notice.docx"), []byte("saved"), 0o600); err != nil {
		t.Fatal(err)
	}
	holder, err := os.Open(filepath.Join(root, "notice.docx"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { holder.Close() })
	if _, err := unix.FcntlInt(holder.Fd(), unix.F_SETLEASE, unix.F_WRLCK); err != nil {
		if errors.Is(err, unix.EINVAL) || errors.Is(err, unix.EACCES) || errors.Is(err, unix.EPERM) {
			t.Skipf("file system does not grant leases here: %v", err)
		}
		t.Fatalf("take lease: %v", err)
	}
	t.Cleanup(func() { _, _ = unix.FcntlInt(holder.Fd(), unix.F_SETLEASE, unix.F_UNLCK) })
	dir, err = os.Open(root)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { dir.Close() })
	return dir, holder
}

func withBusy(t *testing.T, budget time.Duration, hook func()) {
	t.Helper()
	oldBudget, oldHook := busyBudget, onBusy
	busyBudget, onBusy = budget, hook
	t.Cleanup(func() { busyBudget, onBusy = oldBudget, oldHook })
}

func TestOpenatRegularWaitsForRecall(t *testing.T) {
	dir, holder := leasedFile(t)
	entered := false
	// Return the lease only once the open is retrying, as an NFS client
	// returns its delegation after the recall.
	withBusy(t, 5*time.Second, func() {
		entered = true
		go func() {
			time.Sleep(50 * time.Millisecond)
			_, _ = unix.FcntlInt(holder.Fd(), unix.F_SETLEASE, unix.F_UNLCK)
		}()
	})
	fd, err := OpenatRegular(int(dir.Fd()), "notice.docx")
	if err != nil {
		t.Fatalf("open during recall: %v", err)
	}
	file := os.NewFile(uintptr(fd), "notice.docx")
	defer file.Close()
	if !entered {
		t.Fatal("the busy retry path was not taken")
	}
	if data, err := io.ReadAll(file); err != nil || string(data) != "saved" {
		t.Fatalf("read %q, %v", data, err)
	}
}

func TestOpenatRegularGivesUpWithinBudget(t *testing.T) {
	dir, _ := leasedFile(t)
	withBusy(t, 150*time.Millisecond, nil)
	start := time.Now()
	_, err := OpenatRegular(int(dir.Fd()), "notice.docx")
	if !errors.Is(err, unix.EAGAIN) {
		t.Fatalf("expected EAGAIN after the budget, got %v", err)
	}
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("waited %v for a lease that was never returned", elapsed)
	}
}

func TestOpenatRegularDoesNotBlockOnFIFO(t *testing.T) {
	root := t.TempDir()
	if err := unix.Mkfifo(filepath.Join(root, "pipe"), 0o600); err != nil {
		t.Fatal(err)
	}
	dir, err := os.Open(root)
	if err != nil {
		t.Fatal(err)
	}
	defer dir.Close()
	done := make(chan struct{})
	go func() {
		if fd, err := OpenatRegular(int(dir.Fd()), "pipe"); err == nil {
			_ = unix.Close(fd)
		}
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("opening a FIFO blocked")
	}
}
