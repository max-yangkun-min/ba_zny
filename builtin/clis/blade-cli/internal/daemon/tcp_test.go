package daemon

import (
	"bufio"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func tcpPair(t *testing.T) (*Server, net.Conn, *bufio.Reader) {
	t.Helper()
	serverConn, clientConn := net.Pipe()
	t.Cleanup(func() { _ = clientConn.Close() })
	workspace := t.TempDir()
	s := &Server{workspace: workspace, home: workspace}
	go s.handleTCPConn(serverConn, "sandbox-secret")
	return s, clientConn, bufio.NewReader(clientConn)
}

func sendTCP(t *testing.T, conn net.Conn, id, token, method string, params any) {
	t.Helper()
	data, err := json.Marshal(map[string]any{
		"id": id, "token": token, "method": method, "params": params,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := conn.Write(append(data, '\n')); err != nil {
		t.Fatal(err)
	}
}

func readTCP(t *testing.T, conn net.Conn, reader *bufio.Reader) tcpFrame {
	t.Helper()
	_ = conn.SetReadDeadline(time.Now().Add(4 * time.Second))
	var header [4]byte
	if _, err := io.ReadFull(reader, header[:]); err != nil {
		t.Fatal(err)
	}
	data := make([]byte, binary.BigEndian.Uint32(header[:]))
	if _, err := io.ReadFull(reader, data); err != nil {
		t.Fatal(err)
	}
	var frame tcpFrame
	if err := json.Unmarshal(data, &frame); err != nil {
		t.Fatal(err)
	}
	return frame
}

func TestTCPRejectsWrongToken(t *testing.T) {
	s, conn, reader := tcpPair(t)
	sendTCP(t, conn, "bad", "wrong", "write_file", map[string]string{
		"path": "should-not-exist", "content_base64": base64.StdEncoding.EncodeToString([]byte("x")),
	})
	frame := readTCP(t, conn, reader)
	if frame.ID != "bad" || frame.Code != "unauthorized" {
		t.Fatalf("unexpected rejection: %+v", frame)
	}
	if _, err := os.Stat(filepath.Join(s.workspace, "should-not-exist")); !os.IsNotExist(err) {
		t.Fatalf("unauthorized request wrote file: %v", err)
	}
}

func TestTCPDisconnectClearsPreparedExecutions(t *testing.T) {
	s, conn, reader := tcpPair(t)
	for _, id := range []string{"exec-one", "exec-two"} {
		sendTCP(t, conn, "prepare-"+id, "sandbox-secret", "prepare_execution", map[string]string{"execution_id": id})
		if frame := readTCP(t, conn, reader); frame.OK == nil || !*frame.OK {
			t.Fatalf("prepare %s: %+v", id, frame)
		}
	}
	_ = conn.Close()
	deadline := time.Now().Add(3 * time.Second)
	for {
		s.runningMu.Lock()
		remaining := len(s.prepared)
		s.runningMu.Unlock()
		if remaining == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("%d prepared executions remained after disconnect", remaining)
		}
		time.Sleep(10 * time.Millisecond)
	}

	serverConn, retryConn := net.Pipe()
	defer retryConn.Close()
	go s.handleTCPConn(serverConn, "sandbox-secret")
	sendTCP(t, retryConn, "retry", "sandbox-secret", "prepare_execution", map[string]string{"execution_id": "exec-one"})
	if frame := readTCP(t, retryConn, bufio.NewReader(retryConn)); frame.OK == nil || !*frame.OK {
		t.Fatalf("retry after disconnect: %+v", frame)
	}
}

func TestTCPMultiplexesStreamingCommandAndFileRequest(t *testing.T) {
	t.Run("tcp", func(t *testing.T) { testMultiplexesStreamingCommandAndFileRequest(t, tcpPair) })
	t.Run("runtime-unix", func(t *testing.T) { testMultiplexesStreamingCommandAndFileRequest(t, runtimePair) })
}

func testMultiplexesStreamingCommandAndFileRequest(t *testing.T, pair func(*testing.T) (*Server, net.Conn, *bufio.Reader)) {
	s, conn, reader := pair(t)
	sendTCP(t, conn, "prepare", "sandbox-secret", "prepare_execution", map[string]string{"execution_id": "exec-1"})
	if frame := readTCP(t, conn, reader); frame.OK == nil || !*frame.OK {
		t.Fatalf("prepare: %+v", frame)
	}
	sendTCP(t, conn, "command", "sandbox-secret", "execute_command", map[string]any{
		"execution_id": "exec-1", "command": "printf first; sleep 0.2; printf second", "cwd": s.workspace,
	})
	first := readTCP(t, conn, reader)
	if first.ID != "command" || first.Type != "output" {
		t.Fatalf("first frame: %+v", first)
	}
	sendTCP(t, conn, "file", "sandbox-secret", "write_file", map[string]string{
		"path": "note.txt", "content_base64": base64.StdEncoding.EncodeToString([]byte("ok")),
	})
	var output strings.Builder
	bytes, err := base64.StdEncoding.DecodeString(first.Data)
	if err != nil {
		t.Fatal(err)
	}
	output.Write(bytes)
	fileBeforeEnd := false
	for {
		frame := readTCP(t, conn, reader)
		if frame.ID == "file" {
			if frame.OK == nil || !*frame.OK {
				t.Fatalf("file request: %+v", frame)
			}
			fileBeforeEnd = true
		}
		if frame.ID == "command" && frame.Type == "output" {
			bytes, err := base64.StdEncoding.DecodeString(frame.Data)
			if err != nil {
				t.Fatal(err)
			}
			output.Write(bytes)
		}
		if frame.ID == "command" && frame.Type == "result" {
			result, ok := frame.Result.(map[string]any)
			if !ok || result["output"] != "" {
				t.Fatalf("streaming command retained its output: %+v", frame)
			}
			if (frame.OK == nil || !*frame.OK) || output.String() != "firstsecond" || !fileBeforeEnd {
				t.Fatalf("multiplexed result: frame=%+v output=%q fileBeforeEnd=%v", frame, output.String(), fileBeforeEnd)
			}
			break
		}
	}
}

func TestTCPCancelConfirmsProcessExited(t *testing.T) {
	t.Run("tcp", func(t *testing.T) { testCancelConfirmsProcessExited(t, tcpPair) })
	t.Run("runtime-unix", func(t *testing.T) { testCancelConfirmsProcessExited(t, runtimePair) })
}

func testCancelConfirmsProcessExited(t *testing.T, pair func(*testing.T) (*Server, net.Conn, *bufio.Reader)) {
	s, conn, reader := pair(t)
	sendTCP(t, conn, "prepare", "sandbox-secret", "prepare_execution", map[string]string{"execution_id": "exec-stop"})
	if frame := readTCP(t, conn, reader); frame.OK == nil || !*frame.OK {
		t.Fatalf("prepare: %+v", frame)
	}
	sendTCP(t, conn, "command", "sandbox-secret", "execute_command", map[string]any{
		"execution_id": "exec-stop", "command": "printf ready; sleep 30", "cwd": s.workspace,
	})
	if frame := readTCP(t, conn, reader); frame.Type != "output" {
		t.Fatalf("command did not start: %+v", frame)
	}
	sendTCP(t, conn, "cancel", "sandbox-secret", "cancel_execution", map[string]string{"execution_id": "exec-stop"})
	confirmed := false
	for i := 0; i < 3; i++ {
		frame := readTCP(t, conn, reader)
		if frame.ID == "cancel" {
			result, ok := frame.Result.(map[string]any)
			if (frame.OK == nil || !*frame.OK) || !ok || result["stopped"] != true {
				t.Fatalf("cancel: %+v", frame)
			}
			confirmed = true
			break
		}
	}
	if !confirmed {
		t.Fatal("missing stop confirmation")
	}
	s.runningMu.Lock()
	running := s.running["exec-stop"]
	s.runningMu.Unlock()
	if running != nil {
		select {
		case <-running.done:
		default:
			t.Fatal("confirmed before process exited")
		}
	}
}

func TestTCPStopsAllCommandsWhenClientStopsReading(t *testing.T) {
	serverConn, clientConn := net.Pipe()
	defer clientConn.Close()
	workspace := t.TempDir()
	s := &Server{workspace: workspace, home: workspace}
	serverDone := make(chan struct{})
	go func() {
		s.handleTCPConnWithWriteTimeout(serverConn, "sandbox-secret", 100*time.Millisecond)
		close(serverDone)
	}()
	reader := bufio.NewReader(clientConn)
	for _, id := range []string{"writer", "sleeper"} {
		sendTCP(t, clientConn, "prepare-"+id, "sandbox-secret", "prepare_execution", map[string]string{"execution_id": id})
		if frame := readTCP(t, clientConn, reader); frame.OK == nil || !*frame.OK {
			t.Fatalf("prepare %s: %+v", id, frame)
		}
	}

	sendTCP(t, clientConn, "write", "sandbox-secret", "execute_command", map[string]any{
		"execution_id": "writer", "command": "while [ ! -f release ]; do sleep 0.01; done; while :; do printf output; done", "cwd": workspace,
	})
	sendTCP(t, clientConn, "sleep", "sandbox-secret", "execute_command", map[string]any{
		"execution_id": "sleeper", "command": "sleep 30", "cwd": workspace,
	})
	var writer, sleeper *runningExecution
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		s.runningMu.Lock()
		writer, sleeper = s.running["writer"], s.running["sleeper"]
		s.runningMu.Unlock()
		if writer != nil && sleeper != nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if writer == nil || sleeper == nil {
		t.Fatal("both commands did not start")
	}
	if err := os.WriteFile(filepath.Join(workspace, "release"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	select {
	case <-serverDone:
	case <-time.After(3 * time.Second):
		t.Fatal("server stayed blocked on an unread output frame")
	}
	_ = clientConn.SetReadDeadline(time.Now().Add(3 * time.Second))
	var buf [1]byte
	if _, err := clientConn.Read(buf[:]); err != io.EOF {
		t.Fatalf("connection did not close after write timeout: %v", err)
	}
	for _, running := range []*runningExecution{writer, sleeper} {
		select {
		case <-running.done:
		case <-time.After(3 * time.Second):
			t.Fatal("command remained running after connection closed")
		}
	}
}
