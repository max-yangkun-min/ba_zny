package loop

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
)

func TestHeadlessFailureNeverPersistsProviderSecrets(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	service := engine.Server.(childServer)
	service.spec.Headless = true
	engine.Server = service
	engine.Model = s1ChatOutcomeModel{err: errors.New("provider key=private-pat-marker url=https://private.invalid?token=private-token-marker /tmp/private-config")}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "headless-failure", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"task"`)}})
	if err := engine.Run(context.Background(), claim); err == nil {
		t.Fatal("provider failure succeeded")
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(history.Entries)
	for _, secret := range []string{"private-pat-marker", "private-token-marker", "private.invalid", "/tmp/private-config"} {
		if strings.Contains(string(raw), secret) {
			t.Fatalf("durable history leaked %s", secret)
		}
	}
	found := false
	for _, entry := range history.Entries {
		if entry.Kind == "run_end" {
			found = true
			var result map[string]any
			_ = json.Unmarshal(entry.Extra["structured_result"], &result)
			if result["err_msg"] != "服务暂时不可用，请稍后重试。" {
				t.Fatalf("unsafe or missing public failure: %v", result)
			}
		}
	}
	if !found {
		t.Fatal("missing durable failed outcome")
	}
}
