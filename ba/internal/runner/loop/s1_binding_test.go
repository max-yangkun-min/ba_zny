package loop

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type bindingRaceServer struct {
	childServer
	workspace string
	t         *testing.T
	cleaned   bool
	failOnce  bool
	checks    int
}

func (s *bindingRaceServer) ResolveToolEnv(context.Context, serverapi.Lookup) (map[string]string, error) {
	guard, err := sessions.TryHistoryGuard(s.workspace, "s1")
	if err != nil {
		s.t.Fatalf("cleanup could not own the legal preclaim window: %v", err)
	}
	s.cleaned = true
	guard.Close()
	return map[string]string{}, nil
}
func (s *bindingRaceServer) GetExecutionBinding(context.Context, serverapi.Lookup) (serverapi.ExecutionBinding, error) {
	guard, err := sessions.TryHistoryGuard(s.workspace, "s1")
	if err == nil {
		guard.Close()
		s.t.Fatal("binding verified outside history lock")
	}
	if !errors.Is(err, sessions.ErrHistoryBusy) {
		s.t.Fatal(err)
	}
	s.checks++
	if s.failOnce {
		s.failOnce = false
		return serverapi.ExecutionBinding{}, &serverapi.StatusError{Code: 503}
	}
	if !s.cleaned {
		s.t.Fatal("cleanup did not win before claim")
	}
	return serverapi.ExecutionBinding{RuntimeType: "sandbox", ContainerID: "replacement", SandboxAddress: "127.0.0.1:31002"}, nil
}
func TestCleanupBeforeClaimRefreshesBindingWithoutTerminalFailure(t *testing.T) {
	for _, temporaryFailure := range []bool{false, true} {
		t.Run(map[bool]string{false: "changed", true: "temporarily_unavailable"}[temporaryFailure], func(t *testing.T) {
			engine, queue, workspace, _ := childRunFixture(t, false)
			remote := &bindingRaceServer{childServer: engine.Server.(childServer), workspace: workspace, t: t, failOnce: temporaryFailure}
			remote.spec.RuntimeType = "sandbox"
			remote.spec.ContainerID = "removed"
			remote.spec.SandboxAddress = "127.0.0.1:31001"
			remote.spec.Raw, _ = json.Marshal(remote.spec)
			engine.Server = remote
			engine.Model = &fakeModel{}
			opened := 0
			engine.NewTools = func(ctx context.Context, spec serverapi.RunSpec, _ serverapi.Credential, _ map[string]string) (Tool, error) {
				opened++
				if spec.ContainerID != "replacement" || spec.SandboxAddress != "127.0.0.1:31002" {
					t.Fatal("opened stale execution binding")
				}
				return &fakeTool{}, nil
			}
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "binding-race", Kind: "start"})
			if temporaryFailure {
				var pending *PreclaimError
				if err := engine.Run(context.Background(), claim); !errors.As(err, &pending) {
					t.Fatalf("not retryable: %v", err)
				}
				history, err := sessions.ReadRootHistoryAt(workspace, "s1")
				if err != nil {
					t.Fatal(err)
				}
				for _, entry := range history.Entries {
					if entry.Kind == "run_start" || entry.Kind == "run_end" {
						t.Fatal("temporary preparation wrote a terminal run")
					}
				}
				if queue.Client.XLen(context.Background(), "runs:pending").Val() != 1 || queue.Client.Exists(context.Background(), "sess:s1:lease").Val() != 0 {
					t.Fatal("preparation lost delivery or retained lease")
				}
				if opened != 0 {
					t.Fatal("opened execution after failed binding validation")
				}
			}
			if err := engine.Run(context.Background(), claim); err != nil {
				t.Fatal(err)
			}
			if opened != 1 {
				t.Fatalf("execution opens=%d", opened)
			}
			before := remote.checks
			if err := engine.Run(context.Background(), claim); err != nil {
				t.Fatal(err)
			}
			if remote.checks != before || opened != 1 {
				t.Fatal("duplicate claim repeated admission side effects")
			}
		})
	}
}

func TestAdmissionFactoryPanicReleasesWriterAndLease(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		panic("factory panic")
	}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "panic", Kind: "start"})
	if err := engine.Run(context.Background(), claim); err == nil {
		t.Fatal("panic was swallowed")
	}
	guard, err := sessions.TryHistoryGuard(workspace, "s1")
	if err != nil {
		t.Fatalf("preparation leaked history lock: %v", err)
	}
	guard.Close()
	if queue.Client.Exists(context.Background(), "sess:s1:lease").Val() != 0 {
		t.Fatal("preparation leaked capacity lease")
	}
	if queue.Client.XLen(context.Background(), "runs:pending").Val() != 1 {
		t.Fatal("preparation acknowledged before start")
	}
}
