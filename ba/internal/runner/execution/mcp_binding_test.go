package execution

import (
	"context"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestPreparedMCPRuntimeNeedsNoPublishedDaemonPortOrGlobalCredential(t *testing.T) {
	for _, temporary := range []bool{false, true} {
		t.Run(map[bool]string{false: "default", true: "temporary"}[temporary], func(t *testing.T) {
			binding, service := fakeRuntimeBinding(t, nil)
			spec := serverapi.SandboxServiceSpec{UserID: binding.Open.UserId}
			if temporary {
				spec.TemporaryTaskID = "analysis-task"
			}
			prepared := serverapi.PreparedSandbox{ContainerID: binding.Open.ContainerId, Spec: spec, Route: binding.Route}
			t.Setenv("BLADE_SANDBOX_SERVICE_TOKEN", "wrong-global-credential")
			t.Setenv("BLADE_SERVICE_SANDBOX_URL", "127.0.0.1:1")
			actual, err := PreparedSandboxMCPBinding(prepared)
			if err != nil {
				t.Fatal(err)
			}
			wanted := bsspb.RuntimeSandboxKind_RUNTIME_SANDBOX_KIND_DEFAULT
			if temporary {
				wanted = bsspb.RuntimeSandboxKind_RUNTIME_SANDBOX_KIND_TEMPORARY
			}
			if actual.Runtime == nil || actual.Runtime.Open.SandboxType != wanted || actual.Runtime.Open.TaskId != spec.TemporaryTaskID {
				t.Fatal("sandbox type or task binding was lost")
			}
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			client, err := actual.dial(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer client.Close()
			if _, err := client.Call(ctx, "ready-check", "ping", nil, nil); err != nil {
				t.Fatal(err)
			}
			if service.opened.Load() != 1 {
				t.Fatal("runtime used another endpoint")
			}
		})
	}
}

func TestPreparedMCPRuntimeRejectsIncompleteIdentity(t *testing.T) {
	binding, _ := fakeRuntimeBinding(t, nil)
	for _, field := range []string{"container", "user", "endpoint", "credential"} {
		prepared := serverapi.PreparedSandbox{ContainerID: binding.Open.ContainerId, Spec: serverapi.SandboxServiceSpec{UserID: binding.Open.UserId}, Route: binding.Route}
		switch field {
		case "container":
			prepared.ContainerID = ""
		case "user":
			prepared.Spec.UserID = ""
		case "endpoint":
			prepared.Route.GRPCEndpoint = ""
		case "credential":
			prepared.Route.ServiceToken = ""
		}
		if _, err := PreparedSandboxMCPBinding(prepared); err == nil {
			t.Fatalf("accepted incomplete %s binding", field)
		}
	}
}
