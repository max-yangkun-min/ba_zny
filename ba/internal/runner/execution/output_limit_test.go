package execution

import (
	"context"
	"errors"
	"github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type commandServiceFixture struct {
	bsspb.UnimplementedExecServiceServer
	run    func(context.Context, *bsspb.RunCommandRequest) (*bsspb.RunCommandResponse, error)
	attach func(*bsspb.AttachRequest, grpc.ServerStreamingServer[bsspb.ExecOutputChunk]) error
	signal func(context.Context, *bsspb.SignalRequest) (*bsspb.SignalResponse, error)
	starts atomic.Int32
}

func (s *commandServiceFixture) RunCommand(ctx context.Context, r *bsspb.RunCommandRequest) (*bsspb.RunCommandResponse, error) {
	if s.run != nil {
		return s.run(ctx, r)
	}
	return &bsspb.RunCommandResponse{}, nil
}
func (s *commandServiceFixture) Start(context.Context, *bsspb.StartRequest) (*bsspb.StartResponse, error) {
	s.starts.Add(1)
	return &bsspb.StartResponse{ExecId: "one-command"}, nil
}
func (s *commandServiceFixture) Attach(r *bsspb.AttachRequest, stream grpc.ServerStreamingServer[bsspb.ExecOutputChunk]) error {
	return s.attach(r, stream)
}
func (s *commandServiceFixture) Signal(ctx context.Context, r *bsspb.SignalRequest) (*bsspb.SignalResponse, error) {
	return s.signal(ctx, r)
}

func TestBSSCommandOutputIsBoundedAndDrained(t *testing.T) {
	const limit = 100 * 1024
	for _, transport := range []string{"daemon", "stream"} {
		for _, size := range []int{limit, limit * 4} {
			t.Run(transport+"/"+map[int]string{limit: "boundary", limit * 4: "overflow"}[size], func(t *testing.T) {
				service := &commandServiceFixture{}
				if transport == "daemon" {
					service.run = func(_ context.Context, r *bsspb.RunCommandRequest) (*bsspb.RunCommandResponse, error) {
						if r.ContainerId != "prepared-container" || r.MaxOutputBytes != limit {
							t.Error("wrong container")
						}
						return &bsspb.RunCommandResponse{DaemonAvailable: true, Output: strings.Repeat("x", size), ExitCode: 7, TimedOut: true}, nil
					}
				} else {
					service.attach = func(_ *bsspb.AttachRequest, stream grpc.ServerStreamingServer[bsspb.ExecOutputChunk]) error {
						for remaining := size; remaining > 0; {
							n := min(4096, remaining)
							if err := stream.Send(&bsspb.ExecOutputChunk{Stdout: []byte(strings.Repeat("x", n))}); err != nil {
								return err
							}
							remaining -= n
						}
						return stream.Send(&bsspb.ExecOutputChunk{Closed: true, ExitCode: 7})
					}
				}
				environment := testBSSEnvironment(t, func(server *grpc.Server) { bsspb.RegisterExecServiceServer(server, service) })
				var output strings.Builder
				result, err := environment.Execute(context.Background(), Command{Text: "noisy", Timeout: time.Second}, func(data []byte) { output.Write(data) })
				if err != nil || result.ExitCode == nil || *result.ExitCode != 7 || result.Truncated != (size > limit) || len(result.Output) != min(size, limit) || output.Len() != min(size, limit) || (transport == "daemon" && !result.TimedOut) {
					t.Fatalf("output=%d emitted=%d exit=%v truncated=%v timedOut=%v err=%v", len(result.Output), output.Len(), result.ExitCode, result.Truncated, result.TimedOut, err)
				}
				// A complete terminal response must still arrive after excess output was drained.
				if transport == "stream" && service.starts.Load() != 1 {
					t.Fatal("command replayed")
				}
			})
		}
	}
}

func TestBSSExecuteCancelAcknowledgement(t *testing.T) {
	for _, confirmed := range []bool{true, false} {
		t.Run(map[bool]string{true: "stopped", false: "unconfirmed"}[confirmed], func(t *testing.T) {
			entered := make(chan struct{})
			var attaches atomic.Int32
			service := &commandServiceFixture{}
			service.attach = func(_ *bsspb.AttachRequest, stream grpc.ServerStreamingServer[bsspb.ExecOutputChunk]) error {
				if attaches.Add(1) == 1 {
					close(entered)
					<-stream.Context().Done()
					return stream.Context().Err()
				}
				return stream.Send(&bsspb.ExecOutputChunk{Closed: true})
			}
			service.signal = func(_ context.Context, r *bsspb.SignalRequest) (*bsspb.SignalResponse, error) {
				if r.ExecId != "one-command" || r.Signal != "SIGKILL" {
					t.Errorf("stop identity=%v", r)
				}
				if !confirmed {
					return nil, status.Error(codes.Unavailable, "stop not confirmed")
				}
				return &bsspb.SignalResponse{}, nil
			}
			environment := testBSSEnvironment(t, func(server *grpc.Server) { bsspb.RegisterExecServiceServer(server, service) })
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			go func() { <-entered; cancel() }()
			_, err := environment.Execute(ctx, Command{Text: "sleep 10", Timeout: time.Second}, nil)
			if err == nil || errors.Is(err, ErrStopUnconfirmed) == confirmed || service.starts.Load() != 1 {
				t.Fatalf("confirmed=%v starts=%d err=%v", confirmed, service.starts.Load(), err)
			}
		})
	}
}

func TestBSSRunCommandUnknownResultIsNotReplayed(t *testing.T) {
	service := &commandServiceFixture{run: func(context.Context, *bsspb.RunCommandRequest) (*bsspb.RunCommandResponse, error) {
		return nil, status.Error(codes.Unavailable, "reply lost after admission")
	}}
	environment := testBSSEnvironment(t, func(server *grpc.Server) { bsspb.RegisterExecServiceServer(server, service) })
	if _, err := environment.Execute(context.Background(), Command{Text: "side-effect"}, nil); !errors.Is(err, ErrResultUnknown) || service.starts.Load() != 0 {
		t.Fatalf("result=%v replayed=%d", err, service.starts.Load())
	}
}

func TestBSSDaemonOutputBudgetPrecedesGRPCReply(t *testing.T) {
	const produced = 5 << 20
	service := &commandServiceFixture{run: func(_ context.Context, r *bsspb.RunCommandRequest) (*bsspb.RunCommandResponse, error) {
		if r.MaxOutputBytes != maxCommandOutputBytes {
			t.Errorf("missing producer output budget: %d", r.MaxOutputBytes)
		}
		retained := produced
		if r.MaxOutputBytes > 0 {
			retained = min(produced, int(r.MaxOutputBytes))
		}
		return &bsspb.RunCommandResponse{DaemonAvailable: true, Output: strings.Repeat("x", retained), Truncated: retained < produced, ExitCode: 7}, nil
	}}
	environment := testBSSEnvironment(t, func(server *grpc.Server) { bsspb.RegisterExecServiceServer(server, service) })
	emitted := 0
	result, err := environment.Execute(context.Background(), Command{Text: "large-output", Timeout: time.Second}, func(data []byte) { emitted += len(data) })
	if err != nil || result.ExitCode == nil || *result.ExitCode != 7 || len(result.Output) != maxCommandOutputBytes || emitted != maxCommandOutputBytes || !result.Truncated {
		t.Fatalf("output=%d emitted=%d truncated=%v exit=%v error=%v", len(result.Output), emitted, result.Truncated, result.ExitCode, err)
	}
}
