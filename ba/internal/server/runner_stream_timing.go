package server

import (
	"context"
	"encoding/json"
	"reflect"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runnerstream"
)

type streamTiming struct {
	turn, loop                  string
	produced                    time.Time
	started, first              any
	durable, claimed, submitted bool
	duration                    float64
}
type streamTimings struct {
	mu     sync.Mutex
	turns  map[string]*streamTiming
	writes runner.HistoryWrites
	slots  chan struct{}
}

// Observe only live owner first-output ACKs; replay and viewer deliveries never
// manufacture a first-token measurement. Stable write IDs settle duplicate ACKs
// from separate Go instances using the existing history writer lock.
func (s *runnerStreamSource) Observe(event runnerstream.Wire, wires []runnerstream.Wire) func(bool) {
	if s.timing == nil || len(wires) == 0 {
		return nil
	}
	if event["kind"] != "llm_reset" && (event["kind"] != "llm_delta" || event["delta_seq"] != float64(1)) {
		return nil
	}
	produced, _ := event["produced_at"].(string)
	stamp, err := time.Parse(time.RFC3339Nano, produced)
	if err != nil {
		return nil
	}
	payload, _ := wires[len(wires)-1]["payload"].(map[string]any)
	turn, _ := payload["turn_id"].(string)
	loop, _ := payload["loop_name"].(string)
	if turn == "" {
		return nil
	}
	t := s.timing
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.turns == nil {
		t.turns = map[string]*streamTiming{}
	}
	candidate := t.turns[turn]
	if candidate == nil || stamp.After(candidate.produced) {
		candidate = &streamTiming{turn: turn, loop: loop, produced: stamp, started: payload["started_at"], first: payload["first_token_ms"]}
		t.turns[turn] = candidate
	}
	if stamp.Before(candidate.produced) || event["kind"] == "llm_reset" {
		return nil
	}
	if len(t.turns) > 512 {
		var oldest string
		for id, c := range t.turns {
			if oldest == "" || c.produced.Before(t.turns[oldest].produced) {
				oldest = id
			}
		}
		delete(t.turns, oldest)
	}
	return func(delivered bool) {
		if !delivered {
			return
		}
		duration := float64(time.Since(candidate.produced)) / float64(time.Millisecond)
		if duration < 0 {
			return
		}
		t.mu.Lock()
		defer t.mu.Unlock()
		if t.turns[turn] != candidate || candidate.claimed {
			return
		}
		candidate.claimed = true
		candidate.duration = duration
		s.persistTiming(candidate)
	}
}
func (s *runnerStreamSource) observeDurable(records []map[string]any) {
	if s.timing == nil {
		return
	}
	t := s.timing
	t.mu.Lock()
	defer t.mu.Unlock()
	for _, record := range records {
		events, _ := record["events"].([]map[string]any)
		for _, event := range events {
			if event["type"] != "turn:snapshot" {
				continue
			}
			payload, _ := event["payload"].(map[string]any)
			turn, ok := payload["turn"].(projections.TurnProjection)
			if !ok {
				continue
			}
			id := turn.TurnID
			candidate := t.turns[id]
			if candidate == nil {
				continue
			}
			var started, first any
			if turn.StartedAt != nil {
				started = *turn.StartedAt
			}
			if turn.FirstTokenMS != nil {
				first = float64(*turn.FirstTokenMS)
			}
			if (candidate.started != nil && !reflect.DeepEqual(candidate.started, started)) || (candidate.first != nil && !reflect.DeepEqual(candidate.first, first)) {
				delete(t.turns, id)
				continue
			}
			candidate.durable = true
			s.persistTiming(candidate)
		}
	}
}

// Called with the timing mutex held. A bounded, best-effort write never blocks
// projections or message delivery. No timestamp is saved without a real ACK.
func (s *runnerStreamSource) persistTiming(candidate *streamTiming) {
	t := s.timing
	if !candidate.claimed || !candidate.durable || candidate.submitted {
		return
	}
	select {
	case t.slots <- struct{}{}:
	default:
		return
	}
	candidate.submitted = true
	turn, loop, duration := candidate.turn, candidate.loop, candidate.duration
	go func() {
		defer func() { <-t.slots }()
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		data, _ := json.Marshal(map[string]any{"turn_id": turn, "first_token_delivery_ms": duration})
		_, _ = t.writes.Submit(ctx, s.reader.SessionID, "turn_timing:"+turn, "AppendRecord", runner.HistoryWrite{TargetID: turn, Record: sessions.Entry{Kind: "turn_timing", LoopName: loop, Extra: map[string]json.RawMessage{"data": data}}})
	}()
}
