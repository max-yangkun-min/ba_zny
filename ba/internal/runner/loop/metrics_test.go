package loop

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/observability"
)

func chatStartsBySource(t *testing.T) map[string]float64 {
	t.Helper()
	families, err := observability.Registry.Gather()
	if err != nil {
		t.Fatal(err)
	}
	counts := map[string]float64{}
	for _, family := range families {
		if family.GetName() == "blade_agent_chat_started_total" {
			for _, metric := range family.Metric {
				for _, label := range metric.Label {
					if label.GetName() == "source" {
						counts[label.GetValue()] = metric.GetCounter().GetValue()
					}
				}
			}
		}
	}
	return counts
}

func TestChatStartMetricsUseAcceptedHeadlessAndLogicalRun(t *testing.T) {
	for _, source := range []string{"ui", "sdk"} {
		t.Run(source, func(t *testing.T) {
			engine, queue, _, model := childRunFixture(t, false)
			server := engine.Server.(childServer)
			server.spec.Headless = source == "sdk"
			server.spec.Raw, _ = json.Marshal(server.spec)
			engine.Server = server
			// Each root run starts a real child. Child boundaries must not
			// increment the root chat counter, including in headless mode.
			before := chatStartsBySource(t)
			for index, runID := range []string{"first", "next-user-turn"} {
				model.parentCalls, model.childCalls = 0, 0
				claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: runID, Kind: "start",
					Input: &runner.ChatInput{Message: json.RawMessage(`"new user input"`)}})
				if err := engine.Run(context.Background(), claim); err != nil {
					t.Fatal(err)
				}
				if model.childCalls != 1 {
					t.Fatalf("child was not executed exactly once: %d", model.childCalls)
				}
				after := chatStartsBySource(t)
				for _, label := range []string{"ui", "sdk"} {
					want := before[label]
					if label == source {
						want += float64(index + 1)
					}
					if after[label] != want {
						t.Fatalf("started[%s]=%v, want %v", label, after[label], want)
					}
				}
				if len(after) > 2 {
					t.Fatalf("unexpected source labels: %v", after)
				}
			}
		})
	}
}
