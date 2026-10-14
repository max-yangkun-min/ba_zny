package execution

import (
	"context"
	"errors"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"testing"
)

func TestSandboxPreparationRetriesFailureAndCachesOnlySuccess(t *testing.T) {
	environment := newSandboxServiceEnvironment(serverapi.SandboxServiceSpec{})
	calls := 0
	environment.prepare = func(context.Context) (string, error) {
		calls++
		if calls == 1 {
			return "", errors.New("assets unavailable")
		}
		return "sandbox-1", nil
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
