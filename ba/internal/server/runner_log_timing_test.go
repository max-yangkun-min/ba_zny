package server

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
)

func TestRunnerDeliveryTimingUsesFirstCanonicalR2Command(t *testing.T) {
	c, writes := finalizationFixture(t)
	ctx := context.Background()
	appendFinalizationRun(t, c, "r1", true)
	writer, err := writes.Open(ctx, "s1")
	if err != nil {
		t.Fatal(err)
	}
	// Two HTTP workers may receive owner ACKs. They submit the same command
	// while the runner owns history; the first accepted value must survive.
	for _, duration := range []float64{12.5, 999} {
		data, _ := json.Marshal(map[string]any{"turn_id": "r1-assistant", "first_token_delivery_ms": duration})
		entry, err := writes.Submit(ctx, "s1", "turn_timing:r1-assistant", "AppendRecord", runner.HistoryWrite{
			TargetID: "r1-assistant",
			Record:   sessions.Entry{Kind: "turn_timing", LoopName: "root", Extra: map[string]json.RawMessage{"data": data}},
		})
		if err != nil || entry.Kind != "" {
			t.Fatalf("timing was not queued to owner: entry=%v error=%v", entry, err)
		}
	}
	if err := writes.Drain(ctx, "s1", writer); err != nil {
		t.Fatal(err)
	}
	writer.Close()
	history, err := sessions.ReadRootHistoryAt(c.Workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	annotations := 0
	for _, entry := range history.Entries {
		if entry.Kind == "turn_timing" {
			annotations++
		}
	}
	reader := RunnerLogReader{Workspace: c.Workspace, SessionID: "s1"}
	records, err := reader.Read(ctx, 0)
	turns := replayTurns(records)
	if err != nil || annotations != 1 || len(turns) != 1 || turns[0].FirstTokenDeliveryMS == nil || *turns[0].FirstTokenDeliveryMS != 12.5 {
		t.Fatalf("duplicate ACK changed canonical timing: annotations=%d turns=%v error=%v", annotations, turns, err)
	}
}
