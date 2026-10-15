package execution

import (
	"context"
	"github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"net"
	"testing"
	"time"
)

type scriptLifecycle struct {
	bsspb.UnimplementedLifecycleServiceServer
}

func (*scriptLifecycle) EnsureRunning(_ context.Context, req *bsspb.EnsureRunningRequest) (*bsspb.EnsureRunningResponse, error) {
	return &bsspb.EnsureRunningResponse{ContainerId: "test-" + req.UserId}, nil
}

type deadlineScript struct {
	bsspb.UnimplementedExecServiceServer
}

func (*deadlineScript) RunCommand(context.Context, *bsspb.RunCommandRequest) (*bsspb.RunCommandResponse, error) {
	return nil, status.Error(codes.DeadlineExceeded, "sandbox deadline")
}

func TestSandboxScriptRecognizesRPCDeadline(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server := grpc.NewServer()
	bsspb.RegisterLifecycleServiceServer(server, &scriptLifecycle{})
	bsspb.RegisterExecServiceServer(server, &deadlineScript{})
	go server.Serve(listener)
	t.Cleanup(server.Stop)
	t.Setenv("BLADE_SERVICE_SANDBOX_URL", listener.Addr().String())
	t.Setenv("BLADE_SANDBOX_SERVICE_TOKEN", "synthetic-test-token")
	t.Cleanup(func() {
		bssConnection.Lock()
		defer bssConnection.Unlock()
		if bssConnection.conn != nil {
			bssConnection.conn.Close()
			bssConnection.conn = nil
		}
	})
	result, err := ExecuteSandboxScript(context.Background(), "alice", "yes", "/root/work", time.Second)
	if err == nil || !result.TimedOut || result.ExitCode != nil {
		t.Fatalf("result=%+v error=%v", result, err)
	}
}
