package daemon

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/daemonrpc"
)

func runtimePair(t *testing.T) (*Server, net.Conn, *bufio.Reader) {
	t.Helper()
	dir := t.TempDir()
	listener, err := listenRuntimeSocket(filepath.Join(dir, "runtime.sock"))
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	s := &Server{workspace: dir, home: dir}
	done := make(chan struct{})
	go func() {
		s.serveRuntimeSocket(ctx, listener, "sandbox-secret")
		close(done)
	}()
	conn, err := net.Dial("unix", listener.Addr().String())
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	t.Cleanup(func() {
		conn.Close()
		cancel()
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Error("runtime listener did not stop")
		}
	})
	return s, conn, bufio.NewReader(conn)
}

func TestRuntimeSocketMCPStdio(t *testing.T) {
	command, err := exec.LookPath("cat")
	if err != nil {
		t.Fatal(err)
	}
	s, conn, reader := runtimePair(t)
	sendTCP(t, conn, "open", "sandbox-secret", daemonrpc.MethodMCPOpen,
		daemonrpc.MCPOpenParams{ID: "plugin", Command: command, CWD: s.workspace})
	if frame := readTCP(t, conn, reader); frame.ID != "open" || frame.Type != "output" || frame.Data != "" {
		t.Fatalf("MCP process not ready: %+v", frame)
	}
	sendTCP(t, conn, "write", "sandbox-secret", daemonrpc.MethodMCPWrite,
		daemonrpc.MCPWriteParams{ID: "plugin", Data: "cmVxdWVzdAo="})
	var gotOutput, gotWrite bool
	for !gotOutput || !gotWrite {
		frame := readTCP(t, conn, reader)
		switch {
		case frame.ID == "open" && frame.Type == "output" && frame.Data == "cmVxdWVzdAo=":
			gotOutput = true
		case frame.ID == "write" && frame.OK != nil && *frame.OK:
			gotWrite = true
		default:
			t.Fatalf("unexpected MCP frame: %+v", frame)
		}
	}
	sendTCP(t, conn, "close", "sandbox-secret", daemonrpc.MethodMCPClose,
		map[string]string{"id": "plugin"})
	var closed, ended bool
	for !closed || !ended {
		frame := readTCP(t, conn, reader)
		switch {
		case frame.ID == "close" && frame.OK != nil && *frame.OK:
			closed = true
		case frame.ID == "open" && frame.Type == "result":
			ended = true
		default:
			t.Fatalf("unexpected MCP close frame: %+v", frame)
		}
	}
}

func TestRuntimeSocketAndFileSocketKeepSeparateProtocols(t *testing.T) {
	dir := t.TempDir()
	filePath, runtimePath := filepath.Join(dir, "file.sock"), filepath.Join(dir, "runtime.sock")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- Run(ctx, Config{SockPath: filePath, RuntimeSocket: runtimePath, Workspace: dir, Home: dir, Token: "sandbox-secret"})
	}()
	deadline := time.NewTimer(2 * time.Second)
	defer deadline.Stop()
	tick := time.NewTicker(5 * time.Millisecond)
	defer tick.Stop()
	var runtimeConn net.Conn
	for runtimeConn == nil {
		conn, err := net.Dial("unix", runtimePath)
		if err == nil {
			runtimeConn = conn
			break
		}
		select {
		case err := <-done:
			t.Fatalf("startup: %v", err)
		case <-deadline.C:
			t.Fatal("runtime socket did not appear")
		case <-tick.C:
		}
	}
	defer runtimeConn.Close()
	info, err := os.Stat(runtimePath)
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatalf("permissions: %v %v", info, err)
	}
	reader := bufio.NewReader(runtimeConn)
	sendTCP(t, runtimeConn, "runtime-ping", "sandbox-secret", "ping", nil)
	if frame := readTCP(t, runtimeConn, reader); frame.OK == nil || !*frame.OK || frame.ID != "runtime-ping" {
		t.Fatalf("runtime reply: %+v", frame)
	}
	fileConn, err := net.Dial("unix", filePath)
	if err != nil {
		t.Fatal(err)
	}
	defer fileConn.Close()
	if err := json.NewEncoder(fileConn).Encode(map[string]any{"method": "ping"}); err != nil {
		t.Fatal(err)
	}
	var size uint32
	if err := binary.Read(fileConn, binary.BigEndian, &size); err != nil {
		t.Fatal(err)
	}
	var resp response
	if err := json.NewDecoder(io.LimitReader(fileConn, int64(size))).Decode(&resp); err != nil || !resp.OK {
		t.Fatalf("file protocol: %+v %v", resp, err)
	}
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("shutdown stuck")
	}
	runtimeConn.SetReadDeadline(time.Now().Add(time.Second))
	if _, err := runtimeConn.Read(make([]byte, 1)); err == nil {
		t.Fatal("runtime connection not closed at shutdown")
	}
}

func TestRuntimeSocketRequiresTokenAndRejectsWrongToken(t *testing.T) {
	dir := t.TempDir()
	if err := Run(context.Background(), Config{RuntimeSocket: filepath.Join(dir, "runtime.sock")}); err == nil {
		t.Fatal("accepted empty token")
	}
	listener, err := listenRuntimeSocket(filepath.Join(dir, "runtime.sock"))
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	s := &Server{workspace: dir, home: dir}
	go s.serveRuntimeSocket(ctx, listener, "right")
	conn, err := net.Dial("unix", listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	sendTCP(t, conn, "bad", "wrong", "ping", nil)
	if frame := readTCP(t, conn, bufio.NewReader(conn)); frame.Code != "unauthorized" {
		t.Fatalf("reply: %+v", frame)
	}
}
