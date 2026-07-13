package daemon

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestSocketPermissionsAllowHostBackendConnection(t *testing.T) {
	socketPath := filepath.Join(t.TempDir(), "blade-daemon.sock")
	workspace := t.TempDir()
	home := t.TempDir()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		done <- Run(ctx, Config{SockPath: socketPath, Workspace: workspace, Home: home})
	}()

	var info os.FileInfo
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		var err error
		info, err = os.Stat(socketPath)
		if err == nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if info == nil {
		cancel()
		t.Fatalf("daemon socket was not created: %s", socketPath)
	}
	if got := info.Mode().Perm(); got != 0o666 {
		cancel()
		t.Fatalf("socket permissions = %o, want 666", got)
	}

	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("daemon stopped with error: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("daemon did not stop after cancellation")
	}
}

func TestDispatchFileOps(t *testing.T) {
	workspace := t.TempDir()
	home := filepath.Join(workspace, "home")
	if err := os.MkdirAll(home, 0o755); err != nil {
		t.Fatal(err)
	}
	server := &Server{
		workspace: workspace,
		home:      home,
	}

	writeParams, _ := json.Marshal(writeFileParams{
		Path:          "notes/hello.txt",
		ContentBase64: base64.StdEncoding.EncodeToString([]byte("hello")),
	})
	writeResp := server.dispatch(request{Method: "write_file", Params: writeParams})
	if !writeResp.OK {
		t.Fatalf("write_file failed: %+v", writeResp)
	}

	readParams, _ := json.Marshal(readFileParams{Path: "notes/hello.txt"})
	readResp := server.dispatch(request{Method: "read_file", Params: readParams})
	if !readResp.OK {
		t.Fatalf("read_file failed: %+v", readResp)
	}
	result, ok := readResp.Result.(map[string]string)
	if !ok {
		t.Fatalf("unexpected read result type: %T", readResp.Result)
	}
	data, err := base64.StdEncoding.DecodeString(result["content_base64"])
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != "hello" {
		t.Fatalf("unexpected read content: %q", string(data))
	}

	listParams, _ := json.Marshal(listDirParams{Path: "notes"})
	listResp := server.dispatch(request{Method: "list_dir", Params: listParams})
	if !listResp.OK {
		t.Fatalf("list_dir failed: %+v", listResp)
	}
	rows, ok := listResp.Result.([]listDirEntry)
	if !ok {
		t.Fatalf("unexpected list result type: %T", listResp.Result)
	}
	if len(rows) != 1 || rows[0].Name != "hello.txt" {
		t.Fatalf("unexpected list result: %+v", rows)
	}
}

func TestResolvePathRejectsOutsideRoots(t *testing.T) {
	workspace := t.TempDir()
	server := &Server{
		workspace: workspace,
		home:      filepath.Join(workspace, "home"),
	}
	if _, err := server.resolvePath("../../etc/passwd", false); err == nil {
		t.Fatal("expected resolvePath to reject outside path")
	}
}

func TestResolvePathAllowsReadOnlyRootsForReadsOnly(t *testing.T) {
	workspace := t.TempDir()
	metaRoot := filepath.Join(t.TempDir(), "sandbox-meta")
	server := &Server{
		workspace:     workspace,
		home:          filepath.Join(workspace, "home"),
		readOnlyRoots: []string{metaRoot},
	}
	metaFile := filepath.Join(metaRoot, "AGENTS.md")

	if got, err := server.resolvePath(metaFile, true); err != nil || got != metaFile {
		t.Fatalf("expected read-only root to resolve for reads, got path=%q err=%v", got, err)
	}
	if _, err := server.resolvePath(metaFile, false); err == nil {
		t.Fatal("expected read-only root to be rejected for writes/execute cwd")
	}
}

func TestWriteResponseFramesPayloadWithLengthPrefix(t *testing.T) {
	var buf bytes.Buffer
	resp := response{
		OK:     true,
		Result: map[string]string{"output": string(bytes.Repeat([]byte("x"), 70*1024))},
	}

	if err := writeResponse(&buf, resp); err != nil {
		t.Fatal(err)
	}
	if buf.Len() < 5 {
		t.Fatalf("expected framed payload, got %d bytes", buf.Len())
	}

	payloadSize := binary.BigEndian.Uint32(buf.Bytes()[:4])
	payload := buf.Bytes()[4:]
	if int(payloadSize) != len(payload) {
		t.Fatalf("payload size mismatch: header=%d actual=%d", payloadSize, len(payload))
	}

	var decoded response
	if err := json.Unmarshal(payload, &decoded); err != nil {
		t.Fatal(err)
	}
	if !decoded.OK {
		t.Fatalf("expected ok response, got %+v", decoded)
	}
}
