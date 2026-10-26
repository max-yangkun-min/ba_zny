package execution

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"github.com/blade-hq/blade-agent/ba/internal/sandboxcluster"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
)

type coldScriptLifecycle struct {
	bsspb.UnimplementedLifecycleServiceServer
	ready atomic.Bool
	calls atomic.Int64
}

func (s *coldScriptLifecycle) EnsureRunning(ctx context.Context, r *bsspb.EnsureRunningRequest) (*bsspb.EnsureRunningResponse, error) {
	s.calls.Add(1)
	md, _ := metadata.FromIncomingContext(ctx)
	if len(md.Get("authorization")) != 1 || md.Get("authorization")[0] != "Bearer node-a-token" {
		return nil, status.Error(codes.PermissionDenied, "wrong node credential")
	}
	if !s.ready.Load() {
		return nil, status.Error(codes.FailedPrecondition, "sandbox_assets_not_ready")
	}
	return &bsspb.EnsureRunningResponse{ContainerId: "owned-script-container"}, nil
}

type coldScriptExec struct {
	deadlineScript
	calls atomic.Int64
}

func (s *coldScriptExec) Start(ctx context.Context, r *bsspb.StartRequest) (*bsspb.StartResponse, error) {
	s.calls.Add(1)
	return s.deadlineScript.Start(ctx, r)
}

func TestScriptAssetPreparationIsPinnedBoundedAndBeforeExecution(t *testing.T) {
	for _, mode := range []string{"warm", "cold", "placement-changed", "still-missing", "preparation-cancelled"} {
		t.Run(mode, func(t *testing.T) {
			listener, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			life, exec := &coldScriptLifecycle{}, &coldScriptExec{}
			life.ready.Store(mode == "warm")
			node := grpc.NewServer()
			bsspb.RegisterLifecycleServiceServer(node, life)
			bsspb.RegisterExecServiceServer(node, exec)
			go node.Serve(listener)
			t.Cleanup(node.Stop)
			t.Cleanup(sandboxcluster.CloseConnections)
			var moved atomic.Bool
			var resolutions atomic.Int64
			control := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				resolutions.Add(1)
				target, id := listener.Addr().String(), "a"
				if moved.Load() {
					target, id = "127.0.0.1:1", "b"
				}
				_ = json.NewEncoder(w).Encode(sandboxcluster.Route{NodeID: id, Generation: 1, GRPCEndpoint: target, PanelEndpoint: "http://node-" + id + ":9092", PublishHost: "127.0.0.1", ServiceToken: "node-a-token"})
			}))
			t.Cleanup(control.Close)
			t.Setenv("BLADE_SANDBOX_CLUSTER_URL", control.URL)
			t.Setenv("BLADE_OS_SERVICE_TOKEN", "os-token")
			publishes := 0
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			changed := errors.New("placement changed before asset publication")
			prepare := func(ctx context.Context, route sandboxcluster.Route) error {
				publishes++
				if _, bounded := ctx.Deadline(); !bounded {
					t.Error("asset preparation has no timeout")
				}
				if mode == "preparation-cancelled" {
					cancel()
					<-ctx.Done()
					return ctx.Err()
				}
				if route.NodeID != "a" || route.GRPCEndpoint != listener.Addr().String() {
					t.Error("publication lost execution's pinned node")
				}
				if mode == "placement-changed" {
					moved.Store(true)
					return changed
				}
				if mode == "cold" {
					life.ready.Store(true)
					moved.Store(true)                   // Placement advances just after A's publication succeeded.
					time.Sleep(2100 * time.Millisecond) // A fresh resolve would now escape the TTL.
				}
				return nil
			}
			result, err := ExecuteSandboxScript(ctx, "cold-script-"+mode, "true", "/root", time.Second, prepare)
			expectedCreates, expectedPublishes, expectedStarts := int64(1), 1, int64(0)
			if mode == "warm" {
				expectedPublishes, expectedStarts = 0, 1
			}
			if mode == "cold" {
				expectedCreates, expectedStarts = 2, 1
			}
			if mode == "still-missing" {
				expectedCreates = 2
			}
			if life.calls.Load() != expectedCreates || publishes != expectedPublishes || exec.calls.Load() != expectedStarts || resolutions.Load() != 1 {
				t.Fatalf("mode=%s ensure=%d publish=%d commands=%d resolves=%d err=%v", mode, life.calls.Load(), publishes, exec.calls.Load(), resolutions.Load(), err)
			}
			if mode == "preparation-cancelled" && !errors.Is(err, context.Canceled) {
				t.Fatalf("preparation cancellation lost: %v", err)
			}
			if mode == "placement-changed" && !errors.Is(err, changed) {
				t.Fatalf("placement error lost: %v", err)
			}
			if expectedStarts == 1 && (err == nil || !result.TimedOut) {
				t.Fatalf("did not reach original node's command: %v", err)
			}
		})
	}
}
