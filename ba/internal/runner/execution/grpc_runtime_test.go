package execution

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"github.com/blade-hq/blade-agent/ba/internal/sandboxcluster"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
)

type runtimeAdapterServer struct {
	bsspb.UnimplementedCapabilityServiceServer
	handler      func(map[string]any) []Frame
	fragmentSize atomic.Int32
	wrongReady   atomic.Bool
	active       atomic.Int32
	opened       atomic.Int32
	calls        atomic.Int32
}

func (s *runtimeAdapterServer) OpenRuntime(stream grpc.BidiStreamingServer[bsspb.RuntimeRequest, bsspb.RuntimeEvent]) error {
	md, _ := metadata.FromIncomingContext(stream.Context())
	if values := md.Get("authorization"); len(values) != 1 || values[0] != "Bearer scoped-node-credential" {
		return status.Error(codes.Unauthenticated, "wrong node credential")
	}
	request, err := stream.Recv()
	if err != nil {
		return err
	}
	open := request.GetOpen()
	if open == nil {
		return status.Error(codes.InvalidArgument, "binding required")
	}
	open = proto.Clone(open).(*bsspb.RuntimeOpen)
	if s.wrongReady.Load() {
		open.ContainerId = "another-container"
	}
	s.opened.Add(1)
	s.active.Add(1)
	defer s.active.Add(-1)
	if err := stream.Send(&bsspb.RuntimeEvent{Message: &bsspb.RuntimeEvent_Ready{Ready: &bsspb.RuntimeReady{Binding: open}}}); err != nil {
		return err
	}
	for {
		request, err := stream.Recv()
		if err != nil {
			return err
		}
		call := request.GetCall()
		if call == nil {
			return status.Error(codes.InvalidArgument, "call required")
		}
		s.calls.Add(1)
		params := any(nil)
		if err := json.Unmarshal(call.ParamsJson, &params); err != nil {
			return err
		}
		method := strings.ToLower(strings.TrimPrefix(call.Method.String(), "RUNTIME_METHOD_"))
		ok := true
		frames := []Frame{{ID: call.RequestId, Type: "result", OK: &ok, Result: json.RawMessage(`"ok"`)}}
		if s.handler != nil {
			frames = s.handler(map[string]any{"id": call.RequestId, "method": method, "params": params})
		}
		for _, frame := range frames {
			data, err := json.Marshal(frame)
			if err != nil {
				return err
			}
			for offset := 0; offset < len(data); {
				size := int(s.fragmentSize.Load())
				if size == 0 {
					size = runtimeFragmentSize
				}
				end := offset + size
				if end > len(data) {
					end = len(data)
				}
				if err := stream.Send(&bsspb.RuntimeEvent{Message: &bsspb.RuntimeEvent_Fragment{Fragment: &bsspb.RuntimeFragment{Data: data[offset:end], End: end == len(data)}}}); err != nil {
					return err
				}
				offset = end
			}
		}
	}
}

func fakeRuntimeBinding(t *testing.T, handler func(map[string]any) []Frame) (RuntimeBinding, *runtimeAdapterServer) {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	service := &runtimeAdapterServer{handler: handler}
	server := grpc.NewServer()
	bsspb.RegisterCapabilityServiceServer(server, service)
	go server.Serve(listener)
	t.Cleanup(func() { sandboxcluster.CloseConnections(); server.Stop(); listener.Close() })
	return RuntimeBinding{Route: sandboxcluster.Route{NodeID: "node-a", Generation: 3, GRPCEndpoint: listener.Addr().String(), ServiceToken: "scoped-node-credential"}, Open: &bsspb.RuntimeOpen{ProtocolVersion: 1, UserId: "user-a", ContainerId: "container-a", NodeId: "node-a", Generation: 3, SandboxType: bsspb.RuntimeSandboxKind_RUNTIME_SANDBOX_KIND_DEFAULT}}, service
}

func TestBSSRuntimeSetupContextDoesNotOwnAdmittedSession(t *testing.T) {
	binding, service := fakeRuntimeBinding(t, nil)
	setup, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	setup = metadata.AppendToOutgoingContext(setup, "authorization", "Bearer wrong-user-credential")
	first, err := DialBSSRuntime(setup, binding)
	if err != nil {
		t.Fatal(err)
	}
	defer first.Close()
	cancel()
	ctx, stop := context.WithTimeout(context.Background(), time.Second)
	defer stop()
	if _, err := first.Call(ctx, "first", "ping", nil, nil); err != nil {
		t.Fatalf("setup cancellation killed admitted stream: %v", err)
	}
	second, err := DialBSSRuntime(ctx, binding)
	if err != nil {
		t.Fatal(err)
	}
	defer second.Close()
	first.Close()
	if _, err := second.Call(ctx, "second", "ping", nil, nil); err != nil {
		t.Fatalf("one close killed shared node connection: %v", err)
	}
	if service.calls.Load() != 2 {
		t.Fatal("unexpected business calls during setup")
	}
}

func TestBSSRuntimeRejectsDifferentReadyAndInvalidCalls(t *testing.T) {
	binding, service := fakeRuntimeBinding(t, nil)
	service.wrongReady.Store(true)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if client, err := DialBSSRuntime(ctx, binding); err == nil {
		client.Close()
		t.Fatal("accepted a different container binding")
	}
	if service.calls.Load() != 0 {
		t.Fatal("binding failure executed business command")
	}
}

func TestBSSRuntimeLocalRejectionKeepsOtherCallsUsable(t *testing.T) {
	binding, service := fakeRuntimeBinding(t, nil)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	client, err := DialBSSRuntime(ctx, binding)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	for _, call := range []struct {
		method string
		params any
	}{{"arbitrary_target", nil}, {"ping", strings.Repeat("x", runtimeMaxParams+1)}} {
		_, err := client.Call(ctx, newID(), call.method, call.params, nil)
		var rejected runtimeCallRejected
		if !errors.As(err, &rejected) {
			t.Fatalf("expected local request rejection: %v", err)
		}
	}
	if _, err := client.Call(ctx, "healthy", "ping", nil, nil); err != nil {
		t.Fatal(err)
	}
	if service.calls.Load() != 1 {
		t.Fatal("rejected requests reached node")
	}
}

func TestBSSRuntimeLargeResultAndStreamingOutput(t *testing.T) {
	ok := true
	large := strings.Repeat("x", 5<<20)
	binding, _ := fakeRuntimeBinding(t, func(request map[string]any) []Frame {
		id := request["id"].(string)
		result, _ := json.Marshal(large)
		return []Frame{{ID: id, Type: "output", Data: "eA=="}, {ID: id, Type: "result", OK: &ok, Result: result}}
	})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	client, err := DialBSSRuntime(ctx, binding)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	var output string
	raw, err := client.Call(ctx, "large", "execute_command", nil, func(value string) { output += value })
	if err != nil {
		t.Fatal(err)
	}
	var actual string
	if json.Unmarshal(raw, &actual) != nil || actual != large || output != "eA==" {
		t.Fatal("fragmented runtime result or output corrupted")
	}
}

// Fragment boundaries are transport choices, never JSON or method boundaries.
func TestBSSRuntimeFragmentSizes(t *testing.T) {
	for _, size := range []int{1, 17, 8192, runtimeFragmentSize} {
		t.Run(fmt.Sprint(size), func(t *testing.T) {
			binding, service := fakeRuntimeBinding(t, nil)
			service.fragmentSize.Store(int32(size))
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			client, err := DialBSSRuntime(ctx, binding)
			if err != nil {
				t.Fatal(err)
			}
			defer client.Close()
			for _, id := range []string{"first", "second"} {
				raw, err := client.Call(ctx, id, "ping", nil, nil)
				if err != nil || string(raw) != `"ok"` {
					t.Fatalf("response %s: %s %v", id, raw, err)
				}
			}
			if service.opened.Load() != 1 || service.calls.Load() != 2 {
				t.Fatal("fragment size changed connection or replayed calls")
			}
		})
	}
	t.Run("oversized_fragment", func(t *testing.T) {
		ok := true
		binding, service := fakeRuntimeBinding(t, func(request map[string]any) []Frame {
			raw, _ := json.Marshal(strings.Repeat("x", runtimeFragmentSize*2))
			return []Frame{{ID: request["id"].(string), Type: "result", OK: &ok, Result: raw}}
		})
		service.fragmentSize.Store(runtimeFragmentSize + 1)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		client, err := DialBSSRuntime(ctx, binding)
		if err != nil {
			t.Fatal(err)
		}
		defer client.Close()
		if _, err := client.Call(ctx, "oversized", "ping", nil, nil); err == nil {
			t.Fatal("oversized fragment accepted")
		}
	})
}

func TestBSSRuntimeMethodCoverage(t *testing.T) {
	for _, name := range []string{"ping", "prepare_execution", "execute_command", "cancel_execution", "read_file", "read_text", "read_file_chunk", "list_dir", "path_info", "begin_file_write", "write_file_chunk", "commit_file_write", "abort_file_write", "mcp_stdio_open", "mcp_stdio_write", "mcp_stdio_close"} {
		if _, ok := runtimeMethodsByName[name]; !ok {
			t.Fatalf("runtime consumer method missing: %s", name)
		}
	}
}

func TestBSSRuntimeReservesCapacityForCancellation(t *testing.T) {
	ok := true
	binding, _ := fakeRuntimeBinding(t, func(request map[string]any) []Frame {
		if strings.HasPrefix(request["id"].(string), "hold-") {
			return nil
		}
		return []Frame{{ID: request["id"].(string), Type: "result", OK: &ok, Result: json.RawMessage(`{"stopped":true}`)}}
	})
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	client, err := DialBSSRuntime(ctx, binding)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	for i := 0; i < 64; i++ {
		if _, err := client.start(fmt.Sprintf("hold-%d", i), "execute_command", nil); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := client.start("too-many", "ping", nil); err == nil {
		t.Fatal("unbounded ordinary request queue")
	}
	if err := client.Cancel(ctx, "cancel", "held-execution"); err != nil {
		t.Fatalf("full request queue blocked cancellation: %v", err)
	}
}

func TestBSSStdioPackageUploadAndRoundTrip(t *testing.T) {
	source := t.TempDir()
	content := bytes.Repeat([]byte("code"), 300000)
	if err := os.WriteFile(filepath.Join(source, "plugin.js"), content, 0600); err != nil {
		t.Fatal(err)
	}
	var archive bytes.Buffer
	var archivePath, openID string
	committed := false
	ok := true
	reply := []byte("{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}\n")
	binding, _ := fakeRuntimeBinding(t, func(request map[string]any) []Frame {
		id := request["id"].(string)
		params := request["params"].(map[string]any)
		result := map[string]any{}
		switch request["method"] {
		case "begin_file_write":
			archivePath = params["path"].(string)
			result["write_id"] = "archive"
		case "write_file_chunk":
			data, err := base64.StdEncoding.DecodeString(params["content_base64"].(string))
			if err != nil || int(params["offset"].(float64)) != archive.Len() {
				t.Error("package chunk ordering changed")
			}
			archive.Write(data)
			result["next_offset"] = archive.Len()
		case "commit_file_write":
			committed = true
			result["written"] = true
		case "mcp_stdio_open":
			if !committed || params["archive"] != archivePath {
				t.Error("stdio opened before package commit")
			}
			openID = id
			return []Frame{{ID: id, Type: "output", Data: ""}}
		case "mcp_stdio_write":
			return []Frame{{ID: id, Type: "result", OK: &ok, Result: json.RawMessage(`{"written":true}`)}, {ID: openID, Type: "output", Data: base64.StdEncoding.EncodeToString(reply)}}
		case "mcp_stdio_close":
			return []Frame{{ID: id, Type: "result", OK: &ok, Result: json.RawMessage(`{}`)}, {ID: openID, Type: "result", OK: &ok, Result: json.RawMessage(`{}`)}}
		default:
			t.Errorf("unexpected runtime method %v", request["method"])
		}
		data, _ := json.Marshal(result)
		return []Frame{{ID: id, Type: "result", OK: &ok, Result: data}}
	})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	pipe, err := OpenSandboxStdio(ctx, MCPBinding{Runtime: &binding}, StdioCommand{PackageSource: source, PackageRoot: "/root/.blade/mcp-packages/test", Command: "node"})
	if err != nil {
		t.Fatal(err)
	}
	defer pipe.Close()
	if _, err := pipe.Write([]byte("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}\n")); err != nil {
		t.Fatal(err)
	}
	actual := make([]byte, len(reply))
	if _, err := io.ReadFull(pipe, actual); err != nil || !bytes.Equal(actual, reply) {
		t.Fatalf("MCP stdio roundtrip failed: %v", err)
	}
	reader := tar.NewReader(bytes.NewReader(archive.Bytes()))
	header, err := reader.Next()
	if err != nil || header.Name != "plugin.js" {
		t.Fatalf("package archive corrupted: %v", err)
	}
	data, err := io.ReadAll(reader)
	if err != nil || !bytes.Equal(data, content) {
		t.Fatal("package content changed across runtime chunks")
	}
	if err := pipe.Close(); err != nil {
		t.Fatal(err)
	}
	select {
	case <-pipe.(*stdioPipe).done:
	case <-ctx.Done():
		t.Fatal("MCP open call retained after close")
	}
}
