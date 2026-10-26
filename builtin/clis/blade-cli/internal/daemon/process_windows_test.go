package daemon

import (
	"os"
	"os/exec"
	"syscall"
	"testing"
)

func TestProcessAliveAfterExit(t *testing.T) {
	child := exec.Command(os.Args[0], "-test.run=^TestDaemonSingletonChild$", "--", "hold-singleton")
	input, err := child.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = input.Close(); _ = child.Process.Kill(); _ = child.Wait() })
	handle, err := syscall.OpenProcess(_PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(child.Process.Pid))
	if err != nil {
		t.Fatal(err)
	}
	defer syscall.CloseHandle(handle)
	if !processAlive(child.Process.Pid) {
		t.Fatal("running child must be alive")
	}
	_ = input.Close()
	if err := child.Wait(); err != nil {
		t.Fatal(err)
	}
	if processAlive(child.Process.Pid) {
		t.Fatal("an open handle must not keep an exited process alive")
	}
}
