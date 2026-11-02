package execution

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/sandboxcluster"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
)

type bindingClusterLifecycle struct {
	bsspb.UnimplementedLifecycleServiceServer
	owner            string
	temporary        bool
	response         *bsspb.EnsureRunningResponse
	calls            atomic.Int32
	removed          atomic.Int32
	currentTemporary atomic.Value
	runtime          *runtimeAdapterServer
}

func (s *bindingClusterLifecycle) check(ctx context.Context, user string, temporary bool) (*bsspb.EnsureRunningResponse, error) {
	s.calls.Add(1)
	md, _ := metadata.FromIncomingContext(ctx)
	if user != s.owner || temporary != s.temporary || len(md.Get("authorization")) != 1 || md.Get("authorization")[0] != "Bearer scoped-node-credential" {
		return nil, status.Error(codes.PermissionDenied, "wrong owner, sandbox kind, or node credential")
	}
	if s.response != nil {
		return s.response, nil
	}
	// Stop at the authenticated lifecycle boundary; daemon readiness has its own tests.
	return nil, status.Error(codes.FailedPrecondition, "assigned-node-lifecycle-reached")
}
func (s *bindingClusterLifecycle) EnsureRunning(ctx context.Context, r *bsspb.EnsureRunningRequest) (*bsspb.EnsureRunningResponse, error) {
	return s.check(ctx, r.UserId, false)
}
func (s *bindingClusterLifecycle) EnsureTemporary(ctx context.Context, r *bsspb.EnsureTemporaryRequest) (*bsspb.EnsureRunningResponse, error) {
	return s.check(ctx, r.UserId, true)
}

func (s *bindingClusterLifecycle) RemoveTemporary(ctx context.Context, r *bsspb.RemoveTemporaryRequest) (*bsspb.RemoveTemporaryResponse, error) {
	s.removed.Add(1)
	md, _ := metadata.FromIncomingContext(ctx)
	if r.UserId != s.owner || r.ExpectedContainerId == "" || s.response == nil || r.ExpectedContainerId != s.response.ContainerId || len(md.Get("authorization")) != 1 || md.Get("authorization")[0] != "Bearer scoped-node-credential" {
		return nil, status.Error(codes.PermissionDenied, "wrong cleanup node or identity")
	}
	if current, ok := s.currentTemporary.Load().(string); ok {
		if current != r.ExpectedContainerId {
			return &bsspb.RemoveTemporaryResponse{Removed: false}, nil
		}
		s.currentTemporary.Store("")
	}
	return &bsspb.RemoveTemporaryResponse{}, nil
}

func TestPreparedMCPKeepsExecutionNodeAfterPlacementMoves(t *testing.T) {
	for _, temporary := range []bool{false, true} {
		for _, plugin := range []bool{false, true} {
			t.Run(strconv.FormatBool(temporary)+"-plugin-"+strconv.FormatBool(plugin), func(t *testing.T) {
				owner := "pinned-code-mode-" + strconv.FormatBool(temporary)
				key := []byte(strings.Repeat("p", 32))
				container := "owned-" + owner
				start := func(id string) (*bindingClusterLifecycle, string) {
					listener, err := net.Listen("tcp", "127.0.0.1:0")
					if err != nil {
						t.Fatal(err)
					}
					life := &bindingClusterLifecycle{owner: owner, temporary: temporary, response: &bsspb.EnsureRunningResponse{ContainerId: id}, runtime: &runtimeAdapterServer{}}
					server := grpc.NewServer()
					bsspb.RegisterLifecycleServiceServer(server, life)
					bsspb.RegisterCapabilityServiceServer(server, life.runtime)
					go server.Serve(listener)
					t.Cleanup(server.Stop)
					return life, listener.Addr().String()
				}
				a, targetA := start(container)
				b, targetB := start("other-node-container")
				var moved atomic.Bool
				control := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					node, target, generation := "a", targetA, 1
					if moved.Load() {
						node, target, generation = "b", targetB, 2
					}
					_ = json.NewEncoder(w).Encode(map[string]any{"nodeId": node, "generation": generation, "grpcEndpoint": target, "panelEndpoint": "http://127.0.0.1:19092", "publishHost": "127.0.0.1", "serviceToken": "scoped-node-credential"})
				}))
				t.Cleanup(control.Close)
				t.Cleanup(sandboxcluster.CloseConnections)
				t.Setenv("BLADE_SANDBOX_CLUSTER_URL", control.URL)
				t.Setenv("BLADE_OS_SERVICE_TOKEN", "os-credential")
				ss := serverapi.SandboxServiceSpec{UserID: owner}
				if temporary {
					ss.TemporaryTaskID = "pinned-task"
				}
				prepareAPI := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if r.URL.Path != "/internal/runner/prepare-sandbox" {
						http.NotFound(w, r)
						return
					}
					moved.Store(true) // OS now returns B; Python actually prepared A.
					_ = json.NewEncoder(w).Encode(serverapi.PreparedSandbox{
						ContainerID: container,
						Spec:        ss,
						Route:       sandboxcluster.Route{NodeID: "a", Generation: 1, GRPCEndpoint: targetA, PublishHost: "127.0.0.1", ServiceToken: "scoped-node-credential"},
					})
				}))
				t.Cleanup(prepareAPI.Close)
				api, err := serverapi.New(prepareAPI.URL, key)
				if err != nil {
					t.Fatal(err)
				}
				opened, err := Open(serverapi.RunSpec{UserID: owner, SessionID: "session-" + owner, SandboxServiceSpec: &ss}, api)
				if err != nil {
					t.Fatal(err)
				}
				environment := opened.(*sandboxServiceEnvironment)
				t.Cleanup(func() {
					if !environment.closed {
						_ = environment.Close()
					}
				})
				ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
				defer cancel()
				if err := environment.EnsureRunning(ctx); err != nil {
					t.Fatal(err)
				}
				moved.Store(true)
				time.Sleep(2100 * time.Millisecond)
				current, err := sandboxcluster.Resolve(ctx, owner)
				if err != nil || current.NodeID != "b" {
					t.Fatalf("placement did not move: %+v %v", current, err)
				}
				var binding MCPBinding
				if plugin {
					binding, err = PreparedSandboxMCPBinding(serverapi.PreparedSandbox{
						ContainerID: environment.containerID, Spec: environment.spec, Route: environment.route,
					})
				} else {
					binding, err = CodeModeBinding(ctx, environment)
				}
				if err != nil || binding.Runtime == nil || binding.Runtime.Route.GRPCEndpoint != targetA || binding.Runtime.Open.ContainerId != container || binding.Runtime.Open.UserId != owner || binding.Runtime.Open.TaskId != ss.TemporaryTaskID {
					t.Fatalf("prepared binding changed: %v", err)
				}
				client, err := binding.dial(ctx)
				if err != nil {
					t.Fatal(err)
				}
				client.Close()
				if a.runtime.opened.Load() != 1 || b.runtime.opened.Load() != 0 {
					t.Fatal("runtime stream did not use the prepared node")
				}

				if temporary {
					// The same task was replaced on A while this old runner unwinds.
					a.currentTemporary.Store("replacement-container")
				}
				if err := environment.Close(); err != nil {
					t.Fatal(err)
				}
				if b.calls.Load() != 0 || b.removed.Load() != 0 {
					t.Fatal("Code Mode or cleanup touched the replacement node")
				}
				if temporary && a.currentTemporary.Load() != "replacement-container" {
					t.Fatal("stale cleanup removed the successor container")
				}
				if temporary && a.removed.Load() != 1 {
					t.Fatal("temporary cleanup did not use its original node")
				}
			})
		}
	}
}
func TestCodeModeRoutesDefaultAndTemporaryBySandboxSubject(t *testing.T) {
	for _, temporary := range []bool{false, true} {
		t.Run(strconv.FormatBool(temporary), func(t *testing.T) {
			owner := "cluster-binding-owner-" + strconv.FormatBool(temporary)
			listener, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			server := grpc.NewServer()
			bsspb.RegisterLifecycleServiceServer(server, &bindingClusterLifecycle{owner: owner, temporary: temporary})
			go server.Serve(listener)
			t.Cleanup(server.Stop)
			t.Cleanup(sandboxcluster.CloseConnections)
			owners := make(chan string, 1)
			control := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var body struct {
					UserID string `json:"user_id"`
				}
				_ = json.NewDecoder(r.Body).Decode(&body)
				if r.Header.Get("Authorization") != "Bearer os-credential" {
					w.WriteHeader(401)
					return
				}
				owners <- body.UserID
				_ = json.NewEncoder(w).Encode(map[string]any{"nodeId": "node", "generation": 1, "grpcEndpoint": listener.Addr().String(), "panelEndpoint": "http://127.0.0.1:19092", "publishHost": "127.0.0.1", "serviceToken": "scoped-node-credential"})
			}))
			t.Cleanup(control.Close)
			t.Setenv("BLADE_SANDBOX_CLUSTER_URL", control.URL)
			t.Setenv("BLADE_OS_SERVICE_TOKEN", "os-credential")
			t.Setenv("BLADE_SERVICE_SANDBOX_URL", "127.0.0.1:1")
			t.Setenv("BLADE_SANDBOX_SERVICE_TOKEN", "wrong-static-credential")
			ss := &serverapi.SandboxServiceSpec{UserID: owner}
			if temporary {
				ss.TemporaryTaskID = "analysis-task"
			}
			_, err = CodeModeBinding(context.Background(), newSandboxServiceEnvironment(*ss))
			if err == nil || !strings.Contains(err.Error(), "assigned-node-lifecycle-reached") {
				t.Fatalf("did not reach assigned node with correct identity: %v", err)
			}
			if queried := <-owners; queried != owner {
				t.Fatalf("placement queried for %q, want %q", queried, owner)
			}
		})
	}
}
