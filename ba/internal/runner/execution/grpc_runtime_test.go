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
	"github.com/blade-hq/blade-agent/daemonrpc"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
)

type runtimeAdapterServer struct {
	bsspb.UnimplementedCapabilityServiceServer
	handler     func(map[string]any) []Frame
	wrongReady  atomic.Bool
	wrongResult atomic.Bool
	active      atomic.Int32
	opened      atomic.Int32
	calls       atomic.Int32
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
	methods := make(map[string]string)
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
		method, params, err := fixtureParams(call)
		if err != nil {
			return err
		}
		methods[call.RequestId] = method
		ok := true
		frames := []Frame{{ID: call.RequestId, Type: "result", OK: &ok, Result: json.RawMessage(`"ok"`)}}
		if s.handler != nil {
			frames = s.handler(map[string]any{"id": call.RequestId, "method": method, "params": params})
		}
		for _, frame := range frames {
			reply := &bsspb.RuntimeReply{RequestId: frame.ID}
			switch {
			case frame.Type == "output":
				data, err := base64.StdEncoding.Strict().DecodeString(frame.Data)
				if err != nil {
					return err
				}
				if len(data) == 0 && methods[frame.ID] == "mcp_stdio_open" {
					reply.Payload = &bsspb.RuntimeReply_McpReady{McpReady: &bsspb.RuntimeMCPReady{}}
				} else {
					reply.Payload = &bsspb.RuntimeReply_Output{Output: &bsspb.RuntimeOutput{Data: data}}
				}
			case frame.Type == "result" && frame.OK != nil && !*frame.OK:
				reply.Payload = &bsspb.RuntimeReply_Failure{Failure: &bsspb.RuntimeFailure{Code: frame.Code, Message: frame.Error}}
			case frame.Type == "result" && frame.OK != nil:
				result, err := fixtureResult(methods[frame.ID], frame.Result)
				if err == nil {
					reply.Payload = &bsspb.RuntimeReply_Result{Result: result}
				}
			}
			if s.wrongResult.Load() {
				reply.Payload = &bsspb.RuntimeReply_Result{Result: &bsspb.RuntimeResult{Operation: &bsspb.RuntimeResult_CancelExecution{CancelExecution: &bsspb.RuntimeStoppedResult{Stopped: true}}}}
			}
			if err := stream.Send(&bsspb.RuntimeEvent{Message: &bsspb.RuntimeEvent_Reply{Reply: reply}}); err != nil {
				return err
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
	raw, err := client.Call(ctx, "large", "execute_command", daemonrpc.ExecuteCommandParams{}, func(value []byte) { output += string(value) })
	if err != nil {
		t.Fatal(err)
	}
	if raw.GetExecuteCommand() == nil || string(raw.GetExecuteCommand().Output) != large || output != "x" {
		t.Fatal("typed runtime result or raw output corrupted")
	}
}

func TestBSSRuntimeMethodCoverage(t *testing.T) {
	d := (&bsspb.RuntimeCall{}).ProtoReflect().Descriptor().Oneofs().ByName("operation")
	if d.Fields().Len() != 16 {
		t.Fatalf("methods=%d", d.Fields().Len())
	}
	for i := 0; i < d.Fields().Len(); i++ {
		field := d.Fields().Get(i)
		if (&bsspb.RuntimeResult{}).ProtoReflect().Descriptor().Fields().ByName(field.Name()) == nil {
			t.Fatalf("missing typed result for %s", field.Name())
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
		if _, err := client.start(fmt.Sprintf("hold-%d", i), "execute_command", daemonrpc.ExecuteCommandParams{}); err != nil {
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
			return []Frame{{ID: id, Type: "result", OK: &ok, Result: json.RawMessage(`{"closed":true}`)}, {ID: openID, Type: "result", OK: &ok, Result: json.RawMessage(`{"closed":true}`)}}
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

func TestBSSRuntimeRejectsResultForAnotherMethod(t *testing.T) {
	binding, service := fakeRuntimeBinding(t, nil)
	service.wrongResult.Store(true)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	client, err := DialBSSRuntime(ctx, binding)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	if _, err = client.Call(ctx, "mismatch", "ping", nil, nil); !errors.Is(err, ErrResultUnknown) {
		t.Fatalf("wrong result accepted: %v", err)
	}
	service.wrongResult.Store(false)
	if _, err = client.Call(ctx, "next", "ping", nil, nil); err != nil {
		t.Fatal(err)
	}
	if service.calls.Load() != 2 {
		t.Fatal("mismatched result replayed a request")
	}
}
