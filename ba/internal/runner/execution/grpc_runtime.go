package execution

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"github.com/blade-hq/blade-agent/ba/internal/sandboxcluster"
	"google.golang.org/grpc"
	"google.golang.org/grpc/metadata"
	"google.golang.org/protobuf/proto"
)

const runtimeMaxParams = 1 << 20
const runtimeOutputChunkSize = 64 << 10

// RuntimeBinding stays inside the transport boundary; it is not serialized into
// RunSpec/history and contains no sandbox address or component credentials.
type RuntimeBinding struct {
	Route sandboxcluster.Route `json:"-"`
	Open  *bsspb.RuntimeOpen   `json:"-"`
}

type runtimeCallRejected struct {
	message string
	cause   error
}

func (e runtimeCallRejected) Error() string { return e.message }
func (e runtimeCallRejected) Unwrap() error { return e.cause }

type grpcRuntimeWire struct {
	writeMu sync.Mutex
	stream  grpc.BidiStreamingClient[bsspb.RuntimeRequest, bsspb.RuntimeEvent]
	cancel  context.CancelFunc
}

// DialBSSRuntime prepares a scoped stream on the existing per-node connection.
// ctx bounds setup; after Ready, Close owns the stream lifetime just as it did
// for TCP. Ending an MCP setup context must not kill its admitted session.
func DialBSSRuntime(ctx context.Context, binding RuntimeBinding) (*Client, error) {
	if binding.Open == nil || binding.Open.ProtocolVersion != 1 || binding.Open.UserId == "" || binding.Open.ContainerId == "" || binding.Route.GRPCEndpoint == "" || binding.Route.ServiceToken == "" || binding.Route.NodeID != binding.Open.NodeId || binding.Route.Generation != binding.Open.Generation {
		return nil, errors.New("incomplete or mismatched runtime node binding")
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	conn, err := sandboxcluster.Connection(binding.Route.GRPCEndpoint)
	if err != nil {
		return nil, err
	}
	open := proto.Clone(binding.Open).(*bsspb.RuntimeOpen)
	md, _ := metadata.FromOutgoingContext(ctx)
	md = md.Copy()
	md.Set("authorization", "Bearer "+binding.Route.ServiceToken)
	lifetime, cancel := context.WithCancel(metadata.NewOutgoingContext(context.WithoutCancel(ctx), md))
	stopSetup := context.AfterFunc(ctx, cancel)
	accepted := false
	defer func() {
		stopSetup()
		if !accepted {
			cancel()
		}
	}()
	stream, err := bsspb.NewCapabilityServiceClient(conn).OpenRuntime(lifetime, grpc.MaxCallRecvMsgSize(maxFrame+4096), grpc.MaxCallSendMsgSize(runtimeMaxParams+4096))
	if err != nil {
		return nil, err
	}
	type readyResult struct {
		event *bsspb.RuntimeEvent
		err   error
	}
	ready := make(chan readyResult, 1)
	go func() {
		if err := stream.Send(&bsspb.RuntimeRequest{Message: &bsspb.RuntimeRequest_Open{Open: open}}); err != nil {
			ready <- readyResult{err: err}
			return
		}
		event, err := stream.Recv()
		ready <- readyResult{event, err}
	}()
	timer := time.NewTimer(15 * time.Second)
	defer timer.Stop()
	select {
	case result := <-ready:
		if result.err != nil {
			return nil, result.err
		}
		if result.event.GetReady() == nil || !proto.Equal(result.event.GetReady().GetBinding(), open) {
			return nil, errors.New("runtime Ready returned a different instance binding")
		}
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-timer.C:
		return nil, fmt.Errorf("runtime setup timed out")
	}
	if !stopSetup() {
		cancel()
		return nil, ctx.Err()
	}
	if err := ctx.Err(); err != nil {
		cancel()
		return nil, err
	}
	accepted = true
	return newRuntimeClient(&grpcRuntimeWire{stream: stream, cancel: cancel}), nil
}

func (w *grpcRuntimeWire) pendingLimit(method string) int {
	switch method {
	case "cancel_execution", "mcp_stdio_close", "abort_file_write":
		return 68
	default:
		return 64
	}
}
func (w *grpcRuntimeWire) close() error { w.cancel(); return nil }
func (w *grpcRuntimeWire) send(id, method string, params any) error {
	call, err := runtimeRequest(id, method, params)
	if err != nil {
		return err
	}
	w.writeMu.Lock()
	defer w.writeMu.Unlock()
	timer := time.AfterFunc(30*time.Second, w.cancel)
	defer timer.Stop()
	return w.stream.Send(&bsspb.RuntimeRequest{Message: &bsspb.RuntimeRequest_Call{Call: call}})
}

func (w *grpcRuntimeWire) recv() (*bsspb.RuntimeReply, error) {
	event, err := w.stream.Recv()
	if err != nil {
		return nil, err
	}
	reply := event.GetReply()
	if reply == nil || reply.RequestId == "" || len(reply.RequestId) > 128 || proto.Size(reply) > maxFrame {
		return nil, errors.New("invalid typed runtime reply")
	}
	switch v := reply.Payload.(type) {
	case *bsspb.RuntimeReply_Result:
		if runtimeResultMethod(v.Result) == "" {
			return nil, errors.New("missing typed runtime result")
		}
	case *bsspb.RuntimeReply_Failure:
		if v.Failure == nil {
			return nil, errors.New("missing runtime failure")
		}
	case *bsspb.RuntimeReply_Output:
		if v.Output == nil || len(v.Output.Data) > runtimeOutputChunkSize {
			return nil, errors.New("invalid runtime output")
		}
	case *bsspb.RuntimeReply_McpReady:
		if v.McpReady == nil {
			return nil, errors.New("invalid MCP ready")
		}
	default:
		return nil, errors.New("unknown runtime event")
	}
	return reply, nil
}
