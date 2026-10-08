package server

import (
	"encoding/json"
	"github.com/alicebob/miniredis/v2"
	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runnerstream"
	"github.com/redis/go-redis/v9"
	"testing"
	"time"
)

func TestStreamTimingRequiresOwnerACKAndMatchingDurableTurn(t *testing.T) {
	root, _ := replayFile(t, "{\"kind\":\"message\",\"id\":\"t1\",\"log_seq\":1,\"message\":{\"role\":\"assistant\",\"content\":\"done\"}}\n")
	mini := miniredis.RunT(t)
	queue := runner.NewRedisClient(redis.Options{Addr: mini.Addr()})
	defer queue.Client.Close()
	s := &runnerStreamSource{reader: RunnerLogReader{Workspace: root, SessionID: "s1"}, timing: &streamTimings{writes: runner.HistoryWrites{Workspace: root, Queue: queue}, slots: make(chan struct{}, 1)}}
	event := runnerstream.Wire{"kind": "llm_delta", "delta_seq": float64(1), "produced_at": time.Now().Add(-time.Millisecond).UTC().Format(time.RFC3339Nano)}
	wires := []runnerstream.Wire{{"payload": map[string]any{"turn_id": "t1", "loop_name": "root", "started_at": "start", "first_token_ms": float64(2)}}}
	ack := s.Observe(event, wires)
	ack(false)
	started, first := "start", 2
	records := []map[string]any{{"events": []map[string]any{{"type": "turn:snapshot", "payload": map[string]any{"turn": projections.TurnProjection{TurnID: "t1", StartedAt: &started, FirstTokenMS: &first}}}}}}
	s.observeDurable(records)
	if s.timing.turns["t1"].submitted {
		t.Fatal("saved without delivery ACK")
	}
	ack(true)
	ack(true)
	deadline := time.Now().Add(time.Second)
	for {
		h, err := sessions.ReadRootHistoryAt(root, "s1")
		if err != nil {
			t.Fatal(err)
		}
		count := 0
		for _, e := range h.Entries {
			if e.Kind == "turn_timing" {
				count++
				var data map[string]any
				_ = json.Unmarshal(e.Extra["data"], &data)
				if data["first_token_delivery_ms"].(float64) < 0 {
					t.Fatal(data)
				}
			}
		}
		if count == 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("missing timing")
		}
		time.Sleep(time.Millisecond)
	}
	// A snapshot without the producer timestamp cannot confirm this ACK.
	records[0]["events"].([]map[string]any)[0]["payload"].(map[string]any)["turn"] = projections.TurnProjection{TurnID: "t1", FirstTokenMS: &first}
	s.observeDurable(records)
	if s.timing.turns["t1"] != nil {
		t.Fatal("kept timing for a different durable timestamp")
	}
	// Retained replay frames and reset are not delivery measurements.
	event["kind"] = "llm_reset"
	if s.Observe(event, wires) != nil {
		t.Fatal("reset manufactured ACK")
	}
}
