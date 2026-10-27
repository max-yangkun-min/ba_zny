package loop

import (
	"context"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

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
