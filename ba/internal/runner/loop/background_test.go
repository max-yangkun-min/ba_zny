package loop

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type wakeHookServer struct{ childServer }

func (wakeHookServer) GetHookConfigs(context.Context, serverapi.Lookup) ([]json.RawMessage, error) {
	return []json.RawMessage{json.RawMessage(`{"hooks":{"ChatStart":[{"hooks":[{"command":"capture"}]}]}}`)}, nil
}

type wakeHookTool struct {
	message string
	calls   int
}

func (*wakeHookTool) Close() error { return nil }
func (*wakeHookTool) Call(context.Context, string, string, string, map[string]any) ToolResult {
	return ToolResult{}
}
func (t *wakeHookTool) ExecuteHook(_ context.Context, _ string, payload string, _ time.Duration) (int, string, error) {
	var event struct {
		Message string `json:"message"`
	}
	_ = json.Unmarshal([]byte(payload), &event)
	t.calls++
	t.message = event.Message
	return 0, "", nil
}

func TestLegacyBackgroundRequestsAreDrainedBeforePreparation(t *testing.T) {
	_, queue, workspace, _ := childRunFixture(t, false)
	ctx := context.Background()
	engine := Engine{Redis: queue, Workspace: workspace}
	for _, request := range []runner.RunRequest{
		{SessionID: "s1", UserID: "alice", RunID: "bg:previous", Kind: "start"},
		{SessionID: "s1", UserID: "alice", RunID: "old-request", Kind: "start", NotificationID: "bg-123:nonce"},
	} {
		if _, err := queue.SubmitRun(ctx, request); err != nil {
			t.Fatal(err)
		}
	}
	claims, err := queue.ClaimNew(ctx, "runner-1", 2)
	if err != nil || len(claims) != 2 {
		t.Fatalf("claims=%v err=%v", claims, err)
	}
	for _, claim := range claims {
		if err := engine.Run(ctx, claim); err != nil {
			t.Fatal(err)
		}
	}
	size, err := queue.Client.XLen(ctx, "runs:pending").Result()
	if err != nil || size != 0 {
		t.Fatalf("legacy messages still queued: %d %v", size, err)
	}
	history, err := sessions.ReadRootMetadataAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	if sessions.ActiveBusinessRun(history) != nil {
		t.Fatal("a legacy background request started a run")
	}
}
