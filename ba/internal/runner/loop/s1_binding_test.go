package loop

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type bindingRaceServer struct {
	childServer
	workspace    string
	t            *testing.T
	replacement  serverapi.ExecutionBinding
	failOnce     bool
	checks       int
	preparations []string
}

func (s *bindingRaceServer) GetRunSpec(context.Context, serverapi.Lookup) (serverapi.RunSpec, error) {
	guard, err := sessions.TryHistoryGuard(s.workspace, "s1")
	if err != nil {
		s.t.Fatalf("run spec prepared under history lock: %v", err)
	}
	guard.Close()
	s.preparations = append(s.preparations, "spec:"+s.spec.ContainerID)
	return s.spec, nil
}

func (s *bindingRaceServer) ResolveToolEnv(context.Context, serverapi.Lookup) (map[string]string, error) {
	guard, err := sessions.TryHistoryGuard(s.workspace, "s1")
	if err != nil {
		s.t.Fatalf("cleanup could not own the legal preclaim window: %v", err)
	}
	defer guard.Close()
	preparedID := s.spec.ContainerID
	s.preparations = append(s.preparations, "env:"+preparedID)
	// Cleanup wins after preparation, before StartClaim owns the writer.
	s.spec.RuntimeType = s.replacement.RuntimeType
	s.spec.ContainerID, s.spec.SandboxAddress = s.replacement.ContainerID, s.replacement.SandboxAddress
	s.spec.Raw, err = json.Marshal(s.spec)
	if err != nil {
		s.t.Fatal(err)
	}
	return map[string]string{"PREPARED_CONTAINER": preparedID}, nil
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
	return s.replacement, nil
}

func assertBindingPreparationPending(t *testing.T, queue runner.Redis, workspace string) {
	t.Helper()
	ctx := context.Background()
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range history.Entries {
		if entry.Kind == "run_start" || entry.Kind == "run_end" {
			t.Fatal("failed binding preparation wrote a durable run")
		}
	}
	if queue.Client.XLen(ctx, "runs:pending").Val() != 1 || queue.Client.XPending(ctx, "runs:pending", "runners").Val().Count != 1 {
		t.Fatal("preparation lost or acknowledged the pending delivery")
	}
	if queue.Client.Exists(ctx, "sess:{s1}:lease").Val() != 0 || queue.Client.ZCard(ctx, "user:{alice}:leases").Val() != 0 {
		t.Fatal("preparation retained a lease")
	}
	guard, err := sessions.TryHistoryGuard(workspace, "s1")
	if err != nil {
		t.Fatalf("preparation leaked the history writer: %v", err)
	}
	guard.Close()
}

func TestCleanupBeforeClaimRequiresFreshPreparation(t *testing.T) {
	for _, tc := range []struct {
		name             string
		address          string
		temporaryFailure bool
	}{
		{name: "changed_address", address: "127.0.0.1:31002"},
		{name: "same_address", address: "127.0.0.1:31001"},
		{name: "temporarily_unavailable", address: "127.0.0.1:31002", temporaryFailure: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			engine, queue, workspace, _ := childRunFixture(t, false)
			remote := &bindingRaceServer{childServer: engine.Server.(childServer), workspace: workspace, t: t,
				replacement: serverapi.ExecutionBinding{RuntimeType: "sandbox", ContainerID: "replacement", SandboxAddress: tc.address},
				failOnce:    tc.temporaryFailure}
			remote.spec.RuntimeType, remote.spec.ContainerID, remote.spec.SandboxAddress = "sandbox", "removed", "127.0.0.1:31001"
			remote.spec.Raw, _ = json.Marshal(remote.spec)
			engine.Server, engine.Model = remote, &fakeModel{}
			opened := 0
			engine.NewTools = func(_ context.Context, spec serverapi.RunSpec, _ serverapi.Credential, env map[string]string) (Tool, error) {
				opened++
				if spec.ContainerID != "replacement" || spec.SandboxAddress != tc.address || env["PREPARED_CONTAINER"] != "replacement" {
					t.Fatalf("opened stale preparation: container=%q address=%q env=%v", spec.ContainerID, spec.SandboxAddress, env)
				}
				return &fakeTool{}, nil
			}
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "binding-race", Kind: "start"})
			err := engine.Run(context.Background(), claim)
			var pending *PreclaimError
			if !errors.As(err, &pending) {
				t.Fatalf("not retryable: %v", err)
			}
			var status *serverapi.StatusError
			if !tc.temporaryFailure && errors.As(err, &status) {
				t.Fatal("container mismatch fabricated an HTTP failure")
			}
			if opened != 0 || remote.checks != 1 || !reflect.DeepEqual(remote.preparations, []string{"spec:removed", "env:removed"}) {
				t.Fatalf("unexpected failed preparation: opened=%d checks=%d preparation=%v", opened, remote.checks, remote.preparations)
			}
			assertBindingPreparationPending(t, queue, workspace)
			if err := engine.Run(context.Background(), claim); err != nil {
				t.Fatal(err)
			}
			if opened != 1 || remote.checks != 2 || !reflect.DeepEqual(remote.preparations, []string{"spec:removed", "env:removed", "spec:replacement", "env:replacement"}) {
				t.Fatalf("retry did not fully prepare replacement: opened=%d checks=%d preparation=%v", opened, remote.checks, remote.preparations)
			}
			history, err := sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			starts, ends := 0, 0
			for _, entry := range history.Entries {
				if entry.Kind == "run_start" {
					starts++
					var frozen serverapi.RunSpec
					if err := json.Unmarshal(entry.Extra["run_spec"], &frozen); err != nil || frozen.ContainerID != "replacement" {
						t.Fatalf("durable start has stale preparation: container=%q err=%v", frozen.ContainerID, err)
					}
				}
				if entry.Kind == "run_end" {
					ends++
				}
			}
			ctx := context.Background()
			if starts != 1 || ends != 1 || queue.Client.XLen(ctx, "runs:pending").Val() != 0 || queue.Client.XPending(ctx, "runs:pending", "runners").Val().Count != 0 || queue.Client.Exists(ctx, "sess:{s1}:lease").Val() != 0 || queue.Client.ZCard(ctx, "user:{alice}:leases").Val() != 0 {
				t.Fatalf("replacement did not settle exactly once: starts=%d ends=%d", starts, ends)
			}
			if err := engine.Run(context.Background(), claim); err != nil {
				t.Fatal(err)
			}
			if remote.checks != 2 || opened != 1 {
				t.Fatal("duplicate claim repeated admission side effects")
			}
		})
	}
}

func TestPreparedBindingRefreshPreservesIdentityGuards(t *testing.T) {
	for _, tc := range []struct {
		name         string
		preparedType string
		freshType    string
		freshID      string
		reject       bool
	}{
		{name: "same_container_fresh_address", preparedType: "sandbox", freshType: "sandbox", freshID: "prepared"},
		{name: "runtime_type_changed", preparedType: "sandbox", freshType: "daemon", freshID: "prepared", reject: true},
		{name: "daemon_binding_refresh", preparedType: "daemon", freshType: "daemon", freshID: "changed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			engine, queue, workspace, _ := childRunFixture(t, false)
			remote := &bindingRaceServer{childServer: engine.Server.(childServer), workspace: workspace, t: t,
				replacement: serverapi.ExecutionBinding{RuntimeType: tc.freshType, ContainerID: tc.freshID, SandboxAddress: "fresh-address"}}
			remote.spec.RuntimeType, remote.spec.ContainerID, remote.spec.SandboxAddress = tc.preparedType, "prepared", "old-address"
			remote.spec.Raw, _ = json.Marshal(remote.spec)
			engine.Server, engine.Model = remote, &fakeModel{}
			opened := 0
			engine.NewTools = func(_ context.Context, spec serverapi.RunSpec, _ serverapi.Credential, env map[string]string) (Tool, error) {
				opened++
				if spec.ContainerID != tc.freshID || spec.SandboxAddress != "fresh-address" || env["PREPARED_CONTAINER"] != "prepared" {
					t.Fatalf("unexpected binding refresh: spec=%+v env=%v", spec, env)
				}
				return &fakeTool{}, nil
			}
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "binding-refresh", Kind: "start"})
			err := engine.Run(context.Background(), claim)
			if tc.reject {
				var permanent *PermanentError
				var pending *PreclaimError
				if !errors.As(err, &permanent) || errors.As(err, &pending) || opened != 0 {
					t.Fatalf("runtime type guard changed: err=%v opened=%d", err, opened)
				}
				assertBindingPreparationPending(t, queue, workspace)
			} else if err != nil || opened != 1 {
				t.Fatalf("valid binding refresh failed: err=%v opened=%d", err, opened)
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
