package execution

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"google.golang.org/genproto/googleapis/rpc/errdetails"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"
)

func TestSandboxPlanningWritePreservesBSSConfinement(t *testing.T) {
	content := bytes.Repeat([]byte("plan"), 100000)
	calls := 0
	service := &fileServiceFixture{write: func(stream grpc.ClientStreamingServer[bsspb.WriteFileChunk, bsspb.WriteFileResponse]) error {
		first, data, err := collectWrite(stream)
		if err != nil {
			return err
		}
		calls++
		if first.ContainerId != "prepared-container" || first.Path != "/workspace/PLAN.yaml" || first.WorkspaceRoot != "/workspace" || !bytes.Equal(data, content) || !reflect.DeepEqual(first.Tags, []string{"AI 生成"}) {
			t.Errorf("confined write=%v bytes=%d", first, len(data))
		}
		return stream.SendAndClose(&bsspb.WriteFileResponse{BytesWritten: int64(len(data))})
	}}
	s := testBSSEnvironment(t, func(server *grpc.Server) { bsspb.RegisterFileServiceServer(server, service) })
	if err := s.WriteWorkspaceFile(context.Background(), "PLAN.yaml", "/workspace", content, "AI 生成"); err != nil {
		t.Fatal(err)
	}
	for _, input := range [][2]string{{"PLAN.yaml", ""}, {"/outside", "/workspace"}} {
		if err := s.WriteWorkspaceFile(context.Background(), input[0], input[1], content); err == nil {
			t.Fatal("invalid workspace accepted")
		}
	}
	if calls != 1 {
		t.Fatalf("invalid requests reached service: %d", calls)
	}
}

func TestBSSWriteSendsTagsForEmptyAndChunkedFiles(t *testing.T) {
	for _, size := range []int{0, 700000} {
		t.Run(fmt.Sprint(size), func(t *testing.T) {
			data := bytes.Repeat([]byte("x"), size)
			service := &fileServiceFixture{write: func(stream grpc.ClientStreamingServer[bsspb.WriteFileChunk, bsspb.WriteFileResponse]) error {
				first, got, err := collectWrite(stream)
				if err != nil {
					return err
				}
				if first.ContainerId != "prepared-container" || !reflect.DeepEqual(first.Tags, []string{"财务", "AI 生成"}) || !bytes.Equal(got, data) {
					t.Errorf("write envelope/data mismatch: %v", first)
				}
				return stream.SendAndClose(&bsspb.WriteFileResponse{BytesWritten: int64(len(got))})
			}}
			env := testBSSEnvironment(t, func(server *grpc.Server) { bsspb.RegisterFileServiceServer(server, service) })
			if err := env.WriteFile(context.Background(), "/root/report", data, "财务", "AI 生成"); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestBSSFileCommitAcknowledgement(t *testing.T) {
	for _, code := range []codes.Code{codes.Unavailable, codes.Canceled, codes.DeadlineExceeded, codes.PermissionDenied, codes.FailedPrecondition, codes.OK} {
		t.Run(code.String(), func(t *testing.T) {
			name := filepath.Join(t.TempDir(), "committed")
			calls := 0
			service := &fileServiceFixture{write: func(stream grpc.ClientStreamingServer[bsspb.WriteFileChunk, bsspb.WriteFileResponse]) error {
				_, data, err := collectWrite(stream)
				if err != nil {
					return err
				}
				calls++
				if err := os.WriteFile(name, data, 0600); err != nil {
					return err
				}
				if code == codes.OK {
					return stream.SendAndClose(&bsspb.WriteFileResponse{BytesWritten: int64(len(data) + 1)})
				}
				return status.Error(code, "reply lost after file commit")
			}}
			env := testBSSEnvironment(t, func(server *grpc.Server) { bsspb.RegisterFileServiceServer(server, service) })
			err := env.WriteFile(context.Background(), "/root/committed", []byte("committed"))
			data, readErr := os.ReadFile(name)
			if readErr != nil || string(data) != "committed" || calls != 1 {
				t.Fatalf("commit/replay: %q %d %v", data, calls, readErr)
			}
			if !errors.Is(err, ErrResultUnknown) {
				t.Fatalf("lost acknowledgement must be unknown: %v", err)
			}
		})
	}
}

func TestBSSFileWriteExplicitlyRejectedBeforeDispatch(t *testing.T) {
	service := &fileServiceFixture{write: func(stream grpc.ClientStreamingServer[bsspb.WriteFileChunk, bsspb.WriteFileResponse]) error {
		if _, _, err := collectWrite(stream); err != nil {
			return err
		}
		rejected, err := status.New(codes.PermissionDenied, "outside workspace").WithDetails(&errdetails.ErrorInfo{Domain: "blade.sandbox", Reason: "FILE_WRITE_NOT_STARTED"})
		if err != nil {
			return err
		}
		return rejected.Err()
	}}
	env := testBSSEnvironment(t, func(server *grpc.Server) { bsspb.RegisterFileServiceServer(server, service) })
	err := env.WriteFile(context.Background(), "/root/rejected", []byte("no write"))
	if status.Code(err) != codes.PermissionDenied || errors.Is(err, ErrResultUnknown) {
		t.Fatalf("explicit rejection: %v", err)
	}
}

type interruptedFileBody struct{ received <-chan struct{} }

func (r interruptedFileBody) Read([]byte) (int, error) {
	select {
	case <-r.received:
	case <-time.After(time.Second):
	}
	return 0, io.ErrUnexpectedEOF
}
func TestBSSUploadBodyFailureCancelsWithoutCommit(t *testing.T) {
	stopped := make(chan struct{})
	received := make(chan struct{})
	service := &fileServiceFixture{write: func(stream grpc.ClientStreamingServer[bsspb.WriteFileChunk, bsspb.WriteFileResponse]) error {
		_, err := stream.Recv()
		close(received)
		for err == nil {
			_, err = stream.Recv()
		}
		close(stopped)
		if errors.Is(err, io.EOF) {
			t.Error("incomplete body was admitted")
		}
		return err
	}}
	env := testBSSEnvironment(t, func(server *grpc.Server) { bsspb.RegisterFileServiceServer(server, service) })
	id, client, ctx, err := env.fileClient(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	err = WriteSandboxFile(ctx, client, id, "/root/incomplete", "/root", io.MultiReader(bytes.NewBufferString("partial"), interruptedFileBody{received: received}))
	if !errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, ErrResultUnknown) {
		t.Fatalf("body failure: %v", err)
	}
	select {
	case <-stopped:
	case <-time.After(time.Second):
		t.Fatal("failed body left upload stream open")
	}
}
