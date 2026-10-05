package daemon

import (
	"encoding/base64"
	"encoding/json"
	"os/exec"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/daemonrpc"
)

func TestMCPStdioChannelOwnsProcessAndDisconnectStopsIt(t *testing.T) {
	command, err := exec.LookPath("cat")
	if err != nil {
		t.Skip("cat unavailable")
	}
	owner := &mcpStdioOwner{}
	ready := make(chan struct{})
	output := make(chan string, 1)
	finished := make(chan response, 1)
	raw, _ := json.Marshal(daemonrpc.MCPOpenParams{ID: "plugin", Command: command, CWD: t.TempDir()})
	go func() {
		finished <- owner.handle(daemonrpc.MethodMCPOpen, raw, func(chunk []byte) {
			if len(chunk) == 0 {
				close(ready)
			} else {
				output <- string(chunk)
			}
		})
	}()
	select {
	case <-ready:
	case <-time.After(5 * time.Second):
		t.Fatal("process not ready")
	}
	write, _ := json.Marshal(daemonrpc.MCPWriteParams{ID: "plugin", Data: base64.StdEncoding.EncodeToString([]byte("request\n"))})
	owner.handle(daemonrpc.MethodMCPWrite, write, func([]byte) {})
	select {
	case value := <-output:
		if value != "request\n" {
			t.Fatalf("stdout=%q", value)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("stdio write lost")
	}
	owner.close()
	select {
	case <-finished:
	case <-time.After(5 * time.Second):
		t.Fatal("disconnect left process alive")
	}
	owner.mu.Lock()
	remaining := len(owner.processes)
	owner.mu.Unlock()
	if remaining != 0 {
		t.Fatal("process retained after disconnect")
	}
}
