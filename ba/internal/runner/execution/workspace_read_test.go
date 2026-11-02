package execution

import (
	"context"
	"io"
	"net"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/sandboxcluster"
	"google.golang.org/grpc"
	"google.golang.org/grpc/metadata"
)

func testBSSEnvironment(t *testing.T, register func(*grpc.Server)) *sandboxServiceEnvironment {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	check := func(ctx context.Context) {
		md, _ := metadata.FromIncomingContext(ctx)
		if got := md.Get("authorization"); len(got) != 1 || got[0] != "Bearer prepared-node-token" {
			t.Error("prepared node credential lost")
		}
	}
	server := grpc.NewServer(grpc.UnaryInterceptor(func(ctx context.Context, req any, _ *grpc.UnaryServerInfo, next grpc.UnaryHandler) (any, error) {
		check(ctx)
		return next(ctx, req)
	}), grpc.StreamInterceptor(func(srv any, stream grpc.ServerStream, _ *grpc.StreamServerInfo, next grpc.StreamHandler) error {
		check(stream.Context())
		return next(srv, stream)
	}))
	register(server)
	go server.Serve(listener)
	t.Cleanup(sandboxcluster.CloseConnections)
	t.Cleanup(server.Stop)
	environment := newSandboxServiceEnvironment(serverapi.SandboxServiceSpec{})
	environment.prepare = func(context.Context) (serverapi.PreparedSandbox, error) {
		return serverapi.PreparedSandbox{ContainerID: "prepared-container", Spec: serverapi.SandboxServiceSpec{UserID: "prepared-user"}, Route: sandboxcluster.Route{GRPCEndpoint: listener.Addr().String(), ServiceToken: "prepared-node-token"}}, nil
	}
	t.Cleanup(func() { _ = environment.Close() })
	return environment
}

type fileServiceFixture struct {
	bsspb.UnimplementedFileServiceServer
	read  func(*bsspb.ReadFileRequest, grpc.ServerStreamingServer[bsspb.ReadFileChunk]) error
	write func(grpc.ClientStreamingServer[bsspb.WriteFileChunk, bsspb.WriteFileResponse]) error
	stat  *bsspb.StatResponse
}

func (s *fileServiceFixture) ReadFile(r *bsspb.ReadFileRequest, stream grpc.ServerStreamingServer[bsspb.ReadFileChunk]) error {
	return s.read(r, stream)
}
func (s *fileServiceFixture) ReadWorkspaceFile(r *bsspb.ReadFileRequest, stream grpc.ServerStreamingServer[bsspb.ReadFileChunk]) error {
	return s.read(r, stream)
}
func (s *fileServiceFixture) WriteFile(stream grpc.ClientStreamingServer[bsspb.WriteFileChunk, bsspb.WriteFileResponse]) error {
	return s.write(stream)
}
func (s *fileServiceFixture) WriteWorkspaceFile(stream grpc.ClientStreamingServer[bsspb.WriteFileChunk, bsspb.WriteFileResponse]) error {
	return s.write(stream)
}
func (s *fileServiceFixture) Stat(context.Context, *bsspb.StatRequest) (*bsspb.StatResponse, error) {
	return s.stat, nil
}

func TestSandboxAttachmentUsesBSSConfinedRead(t *testing.T) {
	calls := 0
	service := &fileServiceFixture{read: func(r *bsspb.ReadFileRequest, stream grpc.ServerStreamingServer[bsspb.ReadFileChunk]) error {
		calls++
		if r.ContainerId != "prepared-container" || r.Path != "/workspace/p/link.png" || r.WorkspaceRoot != "/workspace/p" {
			t.Errorf("unconfined attachment request: %v", r)
		}
		return stream.Send(&bsspb.ReadFileChunk{Data: []byte("ok")})
	}}
	s := testBSSEnvironment(t, func(server *grpc.Server) { bsspb.RegisterFileServiceServer(server, service) })
	got, err := s.ReadWorkspaceFile(context.Background(), "link.png", "/workspace/p", 101)
	if err != nil || string(got) != "ok" {
		t.Fatalf("read=%q err=%v", got, err)
	}
	for _, input := range [][2]string{{"link.png", ""}, {"../outside", "/workspace/p"}} {
		if _, err = s.ReadWorkspaceFile(context.Background(), input[0], input[1], 101); err == nil {
			t.Fatal("invalid workspace accepted")
		}
	}
	if calls != 1 {
		t.Fatalf("invalid requests reached service: %d", calls)
	}
	if _, err = s.ReadWorkspaceFile(context.Background(), "link.png", "/workspace/p", 1); err == nil {
		t.Fatal("read limit ignored")
	}
}

func collectWrite(stream grpc.ClientStreamingServer[bsspb.WriteFileChunk, bsspb.WriteFileResponse]) (*bsspb.WriteFileChunk, []byte, error) {
	var first *bsspb.WriteFileChunk
	var content []byte
	for {
		r, err := stream.Recv()
		if err == io.EOF {
			return first, content, nil
		}
		if err != nil {
			return nil, nil, err
		}
		if first == nil {
			first = r
		}
		content = append(content, r.Data...)
	}
}
