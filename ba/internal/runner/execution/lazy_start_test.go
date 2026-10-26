package execution

import (
	"context"
	"errors"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/sandboxcluster"
	"testing"
)

func TestSandboxPreparationRetriesFailureAndCachesOnlySuccess(t *testing.T) {
	environment := newSandboxServiceEnvironment(serverapi.SandboxServiceSpec{})
	calls := 0
	environment.prepare = func(context.Context) (serverapi.PreparedSandbox, error) {
		calls++
		if calls == 1 {
			return serverapi.PreparedSandbox{}, errors.New("assets unavailable")
		}
		return serverapi.PreparedSandbox{ContainerID: "sandbox-1", Spec: serverapi.SandboxServiceSpec{UserID: "user"}, Route: sandboxcluster.Route{GRPCEndpoint: "node-a:19090", ServiceToken: "node-token"}}, nil
	}
	if calls != 0 {
		t.Fatal("constructing execution started the sandbox")
	}
	if err := environment.EnsureRunning(context.Background()); err == nil {
		t.Fatal("preparation failure lost")
	}
	if environment.containerID != "" {
		t.Fatal("failed preparation was cached")
	}
	for i := 0; i < 2; i++ {
		if err := environment.EnsureRunning(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	if calls != 2 || environment.containerID != "sandbox-1" {
		t.Fatalf("preparation calls=%d id=%s", calls, environment.containerID)
	}
}

func TestPreparationRejectsContainerWithoutActualNodeBinding(t *testing.T) {
	environment := newSandboxServiceEnvironment(serverapi.SandboxServiceSpec{})
	environment.prepare = func(context.Context) (serverapi.PreparedSandbox, error) {
		return serverapi.PreparedSandbox{ContainerID: "container-on-unknown-node"}, nil
	}
	if err := environment.EnsureRunning(context.Background()); err == nil {
		t.Fatal("container without an actual node binding was accepted")
	}
	if environment.containerID != "" || environment.target != "" {
		t.Fatal("incomplete preparation was cached")
	}
}
