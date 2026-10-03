//go:build !windows

package daemon

import (
	"bufio"
	"encoding/base64"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const commandOutputLimit = 100 * 1024

// Exercise kernel socket buffering as well as the actual daemon dispatcher.
func outputLimitTCPPair(t *testing.T) (*Server, net.Conn, *bufio.Reader) {
	t.Helper()
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	clientConn, err := net.DialTimeout("tcp4", listener.Addr().String(), 3*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = clientConn.Close() })
	serverConn, err := listener.Accept()
	if err != nil {
		t.Fatal(err)
	}
	workspace := t.TempDir()
	s := &Server{workspace: workspace, home: workspace}
	go s.handleTCPConn(serverConn, "sandbox-secret")
	return s, clientConn, bufio.NewReader(clientConn)
}

func TestTCPOutputLimitDrainsNoisyCommand(t *testing.T) {
	s, conn, reader := outputLimitTCPPair(t)
	const executionID = "exec-noisy-drain"
	t.Cleanup(func() {
		_ = conn.Close()
		_, _ = s.cancelExecutionAndWait(executionID, true)
	})
	sendTCP(t, conn, "prepare", "sandbox-secret", "prepare_execution", map[string]string{"execution_id": executionID})
	if frame := readTCP(t, conn, reader); frame.ID != "prepare" || frame.OK == nil || !*frame.OK {
		t.Fatalf("prepare: %+v", frame)
	}
	// Both streams must drain for the shell to write its completion marker and
	// exit with the requested status after more than 4 MiB of combined output.
	script := `printf stdout; printf stderr >&2
i=0
while [ "$i" -lt 512 ]; do
    printf '%4096s' o
    printf '%4096s' e >&2
    i=$((i+1))
done
printf drained > completed
exit 7`
	sendTCP(t, conn, "command", "sandbox-secret", "execute_command", map[string]any{
		"execution_id": executionID, "argv": []string{"/bin/sh", "-c", script},
		"cwd": s.workspace, "max_output_bytes": commandOutputLimit, "timeout_sec": 10,
	})
	var output strings.Builder
	for {
		frame := readTCP(t, conn, reader)
		if frame.ID != "command" {
			t.Fatalf("unexpected request ID: %+v", frame)
		}
		if frame.Type == "output" {
			data, err := base64.StdEncoding.DecodeString(frame.Data)
			if err != nil {
				t.Fatal(err)
			}
			output.Write(data)
			if output.Len() > commandOutputLimit {
				t.Fatalf("streamed %d bytes, limit is %d", output.Len(), commandOutputLimit)
			}
			continue
		}
		result, ok := frame.Result.(map[string]any)
		if frame.Type != "result" || frame.OK == nil || !*frame.OK || !ok ||
			result["exit_code"] != float64(7) || result["truncated"] != true ||
			result["timed_out"] != false || result["output"] != "" {
			t.Fatalf("noisy command result: %+v", frame)
		}
		break
	}
	if output.Len() != commandOutputLimit || !strings.HasPrefix(output.String(), "stdoutstderr") {
		t.Fatalf("output length=%d, missing stdout/stderr prefix=%v", output.Len(), !strings.HasPrefix(output.String(), "stdoutstderr"))
	}
	if data, err := os.ReadFile(filepath.Join(s.workspace, "completed")); err != nil || string(data) != "drained" {
		t.Fatalf("command did not drain to completion: data=%q err=%v", data, err)
	}
	assertTCPUsableAfterOutputLimit(t, s, conn, reader)
}

func TestTCPOutputLimitStillConfirmsNoisyCommandCancellation(t *testing.T) {
	s, conn, reader := outputLimitTCPPair(t)
	const executionID = "exec-noisy-cancel"
	t.Cleanup(func() {
		_ = conn.Close()
		_, _ = s.cancelExecutionAndWait(executionID, true)
	})
	sendTCP(t, conn, "prepare", "sandbox-secret", "prepare_execution", map[string]string{"execution_id": executionID})
	if frame := readTCP(t, conn, reader); frame.ID != "prepare" || frame.OK == nil || !*frame.OK {
		t.Fatalf("prepare: %+v", frame)
	}
	// The marker appears only after 512 KiB have reached stdout/stderr, well
	// beyond both the output cap and a blocked subprocess pipe's capacity.
	script := `i=0
while [ "$i" -lt 64 ]; do
    printf '%4096s' o
    printf '%4096s' e >&2
    i=$((i+1))
done
printf active > after-limit
while :; do printf '%4096s' o; printf '%4096s' e >&2; done`
	sendTCP(t, conn, "command", "sandbox-secret", "execute_command", map[string]any{
		"execution_id": executionID, "argv": []string{"/bin/sh", "-c", script},
		"cwd": s.workspace, "max_output_bytes": commandOutputLimit, "timeout_sec": 10,
	})
	outputBytes := 0
	for outputBytes < commandOutputLimit {
		frame := readTCP(t, conn, reader)
		if frame.ID != "command" || frame.Type != "output" {
			t.Fatalf("command stopped before reaching output limit: %+v", frame)
		}
		data, err := base64.StdEncoding.DecodeString(frame.Data)
		if err != nil {
			t.Fatal(err)
		}
		outputBytes += len(data)
	}
	if outputBytes != commandOutputLimit {
		t.Fatalf("streamed %d bytes, limit is %d", outputBytes, commandOutputLimit)
	}
	deadline := time.Now().Add(3 * time.Second)
	for {
		if _, err := os.Stat(filepath.Join(s.workspace, "after-limit")); err == nil {
			break
		} else if !os.IsNotExist(err) {
			t.Fatal(err)
		}
		if time.Now().After(deadline) {
			t.Fatal("command stopped draining after the output limit")
		}
		time.Sleep(5 * time.Millisecond)
	}
	s.runningMu.Lock()
	running := s.running[executionID]
	s.runningMu.Unlock()
	if running == nil {
		t.Fatal("noisy command exited before cancellation")
	}
	sendTCP(t, conn, "cancel", "sandbox-secret", "cancel_execution", map[string]string{"execution_id": executionID})
	commandEnded, stopped := false, false
	for !commandEnded || !stopped {
		frame := readTCP(t, conn, reader)
		result, ok := frame.Result.(map[string]any)
		if frame.Type != "result" || frame.OK == nil || !*frame.OK || !ok {
			t.Fatalf("unexpected frame after output limit: %+v", frame)
		}
		switch frame.ID {
		case "command":
			if commandEnded || result["exit_code"] != float64(-1) || result["truncated"] != true ||
				result["timed_out"] != false || result["output"] != "" {
				t.Fatalf("cancelled command result: %+v", frame)
			}
			commandEnded = true
		case "cancel":
			if stopped || result["stopped"] != true {
				t.Fatalf("cancel: %+v", frame)
			}
			select {
			case <-running.done:
			default:
				t.Fatal("cancellation confirmed before the process exited")
			}
			stopped = true
		default:
			t.Fatalf("unexpected request ID: %+v", frame)
		}
	}
	assertTCPUsableAfterOutputLimit(t, s, conn, reader)
}

func assertTCPUsableAfterOutputLimit(t *testing.T, s *Server, conn net.Conn, reader *bufio.Reader) {
	t.Helper()
	sendTCP(t, conn, "next", "sandbox-secret", "write_file", map[string]string{
		"path": "after-output.txt", "content_base64": base64.StdEncoding.EncodeToString([]byte("ok")),
	})
	if frame := readTCP(t, conn, reader); frame.ID != "next" || frame.Type != "result" || frame.OK == nil || !*frame.OK {
		t.Fatalf("connection unusable after capped command: %+v", frame)
	}
	if data, err := os.ReadFile(filepath.Join(s.workspace, "after-output.txt")); err != nil || string(data) != "ok" {
		t.Fatalf("request after capped command: data=%q err=%v", data, err)
	}
}
