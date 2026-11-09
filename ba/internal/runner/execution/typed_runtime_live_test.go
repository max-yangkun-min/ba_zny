package execution

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	pb "github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"github.com/blade-hq/blade-agent/ba/internal/sandboxcluster"
	"github.com/blade-hq/blade-agent/daemonrpc"
)

func TestBSSRuntimeLiveTypedOperations(t *testing.T) {
	target := os.Getenv("BA_TYPED_RUNTIME_TARGET")
	if target == "" {
		t.Skip("run from the companion BSS native runtime test")
	}
	root := os.Getenv("BA_TYPED_RUNTIME_ROOT")
	binding := RuntimeBinding{Route: sandboxcluster.Route{GRPCEndpoint: target, ServiceToken: os.Getenv("BA_TYPED_RUNTIME_SERVICE_TOKEN")}, Open: &pb.RuntimeOpen{ProtocolVersion: 1, UserId: "user-1", ContainerId: os.Getenv("BA_TYPED_RUNTIME_CONTAINER"), SandboxType: pb.RuntimeSandboxKind_RUNTIME_SANDBOX_KIND_DEFAULT}}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	client, err := DialBSSRuntime(ctx, binding)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	defer sandboxcluster.CloseConnections()
	seen := map[string]bool{}
	call := func(method string, params any) *pb.RuntimeResult {
		t.Helper()
		r, err := client.Call(ctx, newID(), method, params, nil)
		if err != nil {
			t.Fatalf("%s: %v", method, err)
		}
		seen[method] = true
		return r
	}
	if call("ping", nil).GetPing().GetStatus() != "ok" {
		t.Fatal("ping")
	}
	if !call("prepare_execution", daemonrpc.ExecutionIDParams{ExecutionID: "typed-raw-output"}).GetPrepareExecution().GetPrepared() {
		t.Fatal("prepare")
	}
	var output []byte
	result, err := client.Call(ctx, newID(), "execute_command", daemonrpc.ExecuteCommandParams{ExecutionID: "typed-raw-output", Command: "printf '\\000\\377raw\\n'", Cwd: root, AgentAccess: true, TimeoutSec: 10}, func(data []byte) { output = append(output, data...) })
	if err != nil || result.GetExecuteCommand().ExitCode == nil || *result.GetExecuteCommand().ExitCode != 0 || !bytes.Equal(output, []byte{0, 255, 'r', 'a', 'w', '\n'}) {
		t.Fatalf("real execution output: %v %v", output, err)
	}
	seen["execute_command"] = true
	body := bytes.Repeat([]byte{0, 255, 254, '\n'}, (5<<20)/4)
	name := filepath.Join(root, "binary.dat")
	if err := writeFileChunks(ctx, daemonrpc.BeginFileWriteParams{Path: name, AgentAccess: true}, body, func(ctx context.Context, method string, params any) (*pb.RuntimeResult, error) {
		seen[method] = true
		return client.Call(ctx, newID(), method, params, nil)
	}); err != nil {
		t.Fatal(err)
	}
	if data := call("read_file", daemonrpc.ReadFileParams{Path: name, MaxBytes: 6 << 20, AgentAccess: true}).GetReadFile().Data; !bytes.Equal(body, data) {
		t.Fatal("5MiB binary read changed bytes")
	}
	stream, err := openFileStream(ctx, name, func(ctx context.Context, p daemonrpc.FileChunkParams) (*pb.RuntimeReadChunkResult, error) {
		seen["read_file_chunk"] = true
		r, err := client.Call(ctx, newID(), "read_file_chunk", p, nil)
		return r.GetReadFileChunk(), err
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	data, err := io.ReadAll(stream)
	stream.Close()
	if err != nil || !bytes.Equal(data, body) {
		t.Fatalf("chunk stream: %v", err)
	}
	textName := filepath.Join(root, "text.txt")
	if err := os.WriteFile(textName, []byte("中文\nsecond\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if page := call("read_text", daemonrpc.TextReadParams{Path: textName, Limit: 10, AgentAccess: true}).GetReadText(); page.TotalLines != 2 || !strings.Contains(page.Content, "中文") {
		t.Fatal("text page")
	}
	if len(call("list_dir", daemonrpc.PathParams{Path: root, AgentAccess: true}).GetListDir().Entries) == 0 {
		t.Fatal("directory")
	}
	if !call("path_info", daemonrpc.PathParams{Path: name, AgentAccess: true}).GetPathInfo().Exists {
		t.Fatal("path")
	}
	emptySize := int64(0)
	digest := sha256.Sum256(nil)
	abortedName := filepath.Join(root, "aborted.dat")
	upload := call("begin_file_write", daemonrpc.BeginFileWriteParams{Path: abortedName, AgentAccess: true, Size: &emptySize, SHA256: hex.EncodeToString(digest[:])}).GetBeginFileWrite().WriteId
	if !call("abort_file_write", daemonrpc.WriteIDParams{WriteID: upload}).GetAbortFileWrite().Aborted {
		t.Fatal("abort")
	}
	if _, err := os.Stat(abortedName); !os.IsNotExist(err) {
		t.Fatal("aborted destination was published")
	}
	if !call("prepare_execution", daemonrpc.ExecutionIDParams{ExecutionID: "cancel-me"}).GetPrepareExecution().Prepared {
		t.Fatal("prepare cancel")
	}
	started := make(chan struct{}, 1)
	done := make(chan error, 1)
	go func() {
		_, err := client.Call(ctx, "sleeping", "execute_command", daemonrpc.ExecuteCommandParams{ExecutionID: "cancel-me", Command: "printf started; sleep 30", Cwd: root, AgentAccess: true, TimeoutSec: 35}, func(data []byte) {
			if len(data) > 0 {
				select {
				case started <- struct{}{}:
				default:
				}
			}
		})
		done <- err
	}()
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("real command never started")
	}
	stop, stopCancel := context.WithTimeout(ctx, 12*time.Second)
	err = client.Cancel(stop, "stop-real", "cancel-me")
	stopCancel()
	if err != nil {
		t.Fatal(err)
	}
	seen["cancel_execution"] = true
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-ctx.Done():
		t.Fatal("cancel did not finish command")
	}
	packageSource := filepath.Join(root, "plugin-source")
	if err := os.Mkdir(packageSource, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(packageSource, "data.txt"), []byte("package"), 0600); err != nil {
		t.Fatal(err)
	}
	packageRoot := filepath.Join(root, "plugin-installed")
	pipe, err := OpenSandboxStdio(ctx, MCPBinding{Runtime: &binding}, StdioCommand{PackageSource: packageSource, PackageRoot: packageRoot, Command: "cat", CWD: root})
	if err != nil {
		t.Fatal(err)
	}
	line := []byte("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}\n")
	if _, err := pipe.Write(line); err != nil {
		pipe.Close()
		t.Fatal(err)
	}
	echoed := make([]byte, len(line))
	if _, err := io.ReadFull(pipe, echoed); err != nil || !bytes.Equal(echoed, line) {
		pipe.Close()
		t.Fatalf("real MCP stdio: %v", err)
	}
	if err := pipe.Close(); err != nil {
		t.Fatal(err)
	}
	for _, method := range []string{"mcp_stdio_open", "mcp_stdio_write", "mcp_stdio_close"} {
		seen[method] = true
	}
	if content, err := os.ReadFile(filepath.Join(packageRoot, "data.txt")); err != nil || string(content) != "package" {
		t.Fatalf("MCP package was not installed: %v", err)
	}
	if len(seen) != 16 {
		t.Fatalf("only %d methods exercised: %v", len(seen), seen)
	}
	t.Log("TYPED_RUNTIME_NATIVE_OK methods=16 binary=5MiB cancellation=confirmed mcp=real-process")
}
