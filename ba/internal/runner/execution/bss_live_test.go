package execution

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// Run with BSS_LIVE_TEST=1 and the standard runner BSS environment to exercise
// the Go runner adapter against a real sandbox service.
func TestSandboxServiceLive(t *testing.T) {
	if os.Getenv("BSS_LIVE_TEST") != "1" {
		t.Skip("set BSS_LIVE_TEST=1 to call a live sandbox service")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	env := newSandboxServiceEnvironment(serverapi.SandboxServiceSpec{
		UserID: os.Getenv("BSS_LIVE_USER_ID"), SandboxType: "default",
	})
	var prepared *serverapi.PreparedSandbox
	// An external integration harness may supply the actual BA-style prepared
	// handoff. This tests a fresh runner process without giving it a control
	// credential; it is not a persisted RunSpec or an authority implementation.
	if file := os.Getenv("BSS_LIVE_PREPARED_FILE"); file != "" {
		data, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		var value serverapi.PreparedSandbox
		if err := json.Unmarshal(data, &value); err != nil {
			t.Fatal(err)
		}
		prepared = &value
		env.prepare = func(context.Context) (serverapi.PreparedSandbox, error) { return value, nil }
	}
	defer env.Close()
	if err := env.EnsureRunning(ctx); err != nil {
		t.Fatal(err)
	}
	name := "/tmp/blade-bss-runner-smoke.txt"
	defer func() {
		_, _ = env.Execute(context.Background(), Command{Text: "rm -f " + shellQuote(name), CWD: "/root", Timeout: 10 * time.Second}, nil)
	}()
	want := []byte("runner-to-bss-ok\n")
	if err := env.WriteFile(ctx, name, want, "财务", "AI 生成"); err != nil {
		t.Fatal(err)
	}
	if err := env.WriteFile(ctx, name, want); err != nil {
		t.Fatal(err)
	}
	checkTags := `python3 -c 'import os,json,sys; assert json.loads(os.getxattr(sys.argv[1],"user.blade_agent.tags")) == ["财务","AI 生成"]' ` + shellQuote(name)
	tagResult, tagErr := env.Execute(ctx, Command{Text: checkTags, CWD: "/root", Timeout: 10 * time.Second}, nil)
	if tagErr != nil || tagResult.ExitCode == nil || *tagResult.ExitCode != 0 {
		t.Fatalf("ordinary file tags/edit preservation: %+v %v", tagResult, tagErr)
	}
	t.Log("ordinary FileService write stored file tags and an untagged update preserved them")
	got, err := env.ReadFile(ctx, name, 1024)
	if err != nil || string(got) != string(want) {
		t.Fatalf("read file = %q, err=%v", got, err)
	}
	info, err := env.Stat(ctx, name)
	if err != nil || !info.Exists || info.Size != int64(len(want)) {
		t.Fatalf("stat = %+v, err=%v", info, err)
	}
	entries, err := env.List(ctx, "/tmp")
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, entry := range entries {
		if entry.Name == strings.TrimPrefix(name, "/tmp/") {
			found = true
		}
	}
	if !found {
		t.Fatal("BSS List did not return the written file")
	}
	page, err := env.ReadText(ctx, name, 0, 10)
	if err != nil || !strings.Contains(page.Content, "runner-to-bss-ok") {
		t.Fatalf("read text = %+v, err=%v", page, err)
	}
	largeTextName := name + ".large"
	defer env.Execute(context.Background(), Command{Text: "rm -f " + shellQuote(largeTextName), CWD: "/root", Timeout: 10 * time.Second}, nil)
	createdText, textErr := env.Execute(ctx, Command{Text: `python3 -c 'import pathlib,sys; pathlib.Path(sys.argv[1]).write_bytes(b"abc\n"*(4<<20))' ` + shellQuote(largeTextName), CWD: "/root", Timeout: 10 * time.Second}, nil)
	if textErr != nil || createdText.ExitCode == nil || *createdText.ExitCode != 0 {
		t.Fatalf("create paged source: %+v %v", createdText, textErr)
	}
	largePage, textErr := env.ReadText(ctx, largeTextName, 1000000, 1)
	if textErr != nil || largePage.TotalLines != 4<<20 || largePage.Content != "1000001\tabc" {
		t.Fatalf("real large text page: %+v %v", largePage, textErr)
	}
	t.Log("real 16 MiB source produced one bounded text page through FileService")
	largeStream, streamErr := env.ReadFileStream(ctx, largeTextName)
	if streamErr != nil {
		t.Fatal(streamErr)
	}
	streamed, streamErr := io.Copy(io.Discard, largeStream)
	closeStreamErr := largeStream.Close()
	largeDigest := sha256.Sum256(bytes.Repeat([]byte("abc\n"), 4<<20))
	if streamErr != nil || closeStreamErr != nil || streamed != 16<<20 || largeStream.SHA256 != fmt.Sprintf("%x", largeDigest) {
		t.Fatalf("bounded runtime read: bytes=%d read=%v close=%v", streamed, streamErr, closeStreamErr)
	}
	changedStream, streamErr := env.ReadFileStream(ctx, largeTextName)
	if streamErr != nil {
		t.Fatal(streamErr)
	}
	defer changedStream.Close()
	mutation, mutationErr := env.Execute(ctx, Command{Text: `python3 -c 'import sys; f=open(sys.argv[1],"r+b"); f.write(b"X"); f.close()' ` + shellQuote(largeTextName), CWD: "/root", Timeout: 10 * time.Second}, nil)
	if mutationErr != nil || mutation.ExitCode == nil || *mutation.ExitCode != 0 {
		t.Fatalf("mutate source: %+v %v", mutation, mutationErr)
	}
	if _, err := io.Copy(io.Discard, changedStream); err == nil {
		t.Fatal("same-size in-place mutation accepted by BSS runtime reader")
	}
	if err := changedStream.Close(); err != nil {
		t.Fatal(err)
	}
	t.Log("real 16 MiB BSS runtime stream preserved SHA-256 and rejected an in-place same-size mutation")
	stream, err := env.ReadFileStream(ctx, name)
	if err != nil {
		t.Fatal(err)
	}
	streamData, err := io.ReadAll(stream)
	closeErr := stream.Close()
	if err != nil || closeErr != nil || string(streamData) != string(want) || stream.Size != int64(len(want)) || stream.SHA256 == "" {
		t.Fatalf("file stream data=%q size=%d sha=%q err=%v close=%v", streamData, stream.Size, stream.SHA256, err, closeErr)
	}
	result, err := env.Execute(ctx, Command{Text: "cat " + shellQuote(name), CWD: "/root", Timeout: 15 * time.Second}, nil)
	if err != nil || result.ExitCode == nil || *result.ExitCode != 0 || result.Output != string(want) {
		t.Fatalf("execute = %+v, err=%v", result, err)
	}
	// Exercise a real producer above the default gRPC message limit. The daemon
	// must drain it while retaining only the runner budget and terminal metadata.
	large, err := env.Execute(ctx, Command{Text: `python3 -c 'import sys; sys.stdout.write("x"*(5<<20))'`, CWD: "/root", Timeout: 10 * time.Second}, nil)
	if err != nil || large.ExitCode == nil || *large.ExitCode != 0 || !large.Truncated || len(large.Output) != maxCommandOutputBytes {
		t.Fatalf("large daemon output=%d truncated=%v error=%v", len(large.Output), large.Truncated, err)
	}
	t.Log("real 5 MiB command output was drained at the daemon and returned as a truncated100KiB result")
	if prepared != nil {
		verifyLiveMCPPackage(t, ctx, env, *prepared)
	}
}

func verifyLiveMCPPackage(t *testing.T, ctx context.Context, env *sandboxServiceEnvironment, prepared serverapi.PreparedSandbox) {
	t.Helper()
	source := t.TempDir()
	const destination = "/root/.blade/qa-native-mcp"
	defer env.Execute(context.Background(), Command{Text: "rm -rf " + shellQuote(destination), CWD: "/root", Timeout: 10 * time.Second}, nil)
	// Larger than one runtime write chunk; the tool verifies the actual payload
	// arrived. The fixture implements MCP, while the real SDK/daemon owns stdio.
	payload := bytes.Repeat([]byte{0x5a}, 2<<20)
	if err := os.WriteFile(filepath.Join(source, "padding.bin"), payload, 0600); err != nil {
		t.Fatal(err)
	}
	const script = `import hashlib, json, pathlib, sys
for line in sys.stdin:
    request = json.loads(line)
    if "id" not in request:
        continue
    method, params = request.get("method"), request.get("params", {})
    if method == "initialize":
        result = {"protocolVersion": params["protocolVersion"], "capabilities": {"tools": {}}, "serverInfo": {"name": "bss-qa", "version": "1"}}
    elif method == "ping":
        result = {}
    elif method == "tools/list":
        result = {"tools": [{"name": "qa_echo", "description": "Verify native stdio and uploaded payload", "inputSchema": {"type": "object", "properties": {"text": {"type": "string"}}, "required": ["text"]}}]}
    elif method == "tools/call":
        payload = pathlib.Path(__file__).with_name("padding.bin").read_bytes()
        result = {"content": [{"type": "text", "text": params["arguments"]["text"] + ":" + str(len(payload)) + ":" + hashlib.sha256(payload).hexdigest()}]}
    else:
        print(json.dumps({"jsonrpc": "2.0", "id": request["id"], "error": {"code": -32601, "message": "unknown method"}}), flush=True)
        continue
    print(json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}), flush=True)
`
	if err := os.WriteFile(filepath.Join(source, "server.py"), []byte(script), 0600); err != nil {
		t.Fatal(err)
	}
	binding, err := PreparedSandboxMCPBinding(prepared)
	if err != nil {
		t.Fatal(err)
	}
	session, err := ConnectSandboxMCP(ctx, binding, StdioCommand{PackageSource: source, PackageRoot: destination, Command: "python3", Args: []string{"-u", destination + "/server.py"}, CWD: "/root"})
	if err != nil {
		t.Fatal(err)
	}
	defer session.Close()
	tools, err := session.ListTools(ctx, nil)
	if err != nil || len(tools.Tools) != 1 || tools.Tools[0].Name != "qa_echo" {
		t.Fatal("native MCP discovery failed", err)
	}
	result, err := session.CallTool(ctx, &mcp.CallToolParams{Name: "qa_echo", Arguments: map[string]any{"text": "native-mcp-ok"}})
	if err != nil || result.IsError || len(result.Content) != 1 {
		t.Fatal("native MCP call failed", err)
	}
	text, ok := result.Content[0].(*mcp.TextContent)
	if !ok || text.Text != fmt.Sprintf("native-mcp-ok:%d:%x", len(payload), sha256.Sum256(payload)) {
		t.Fatal("native MCP payload/tool result mismatch")
	}
	if err := session.Close(); err != nil {
		t.Fatal("native MCP close failed", err)
	}
	t.Log("native MCP: 2 MiB package upload with content hash verification, in-container Python stdio, tool discovery/call/close passed")
}
