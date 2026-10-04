package projections

import (
	"encoding/json"
	"fmt"
	"os"
	"testing"
	"time"
)

type eventContractFixture struct {
	Events []struct {
		Type      string         `json:"type"`
		Timestamp time.Time      `json:"timestamp"`
		Payload   map[string]any `json:"payload"`
	} `json:"events"`
	Records  []map[string]any `json:"records"`
	Expected []map[string]any `json:"expected_ui"`
}

type contractStore []map[string]any

func (s contractStore) Entries(_ *string) ([]map[string]any, error) { return s, nil }

func loadEventContract(t *testing.T) eventContractFixture {
	t.Helper()
	raw, err := os.ReadFile("../../runner/testdata/event_terminal_child.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture eventContractFixture
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	return fixture
}

func contractUIView(turn TurnProjection) map[string]any {
	blocks := []map[string]any{}
	for _, block := range turn.Blocks {
		blocks = append(blocks, map[string]any{"type": string(block.Type), "content": block.Content})
	}
	view := map[string]any{"kind": string(turn.Kind), "turn_id": turn.TurnID, "loop_id": turn.LoopID, "status": string(turn.Status), "role": string(turn.Role), "blocks": blocks}
	if turn.Kind == KindContext {
		raw, _ := json.Marshal(turn)
		var fields map[string]any
		_ = json.Unmarshal(raw, &fields)
		for _, key := range []string{"context_name", "context_order", "context_action", "context_revision", "context_content", "display_title"} {
			view[key] = fields[key]
		}
	}
	return view
}

func sameContractJSON(a, b any) bool {
	left, _ := json.Marshal(a)
	right, _ := json.Marshal(b)
	return string(left) == string(right)
}

func checkEventContract(fixture eventContractFixture) error {
	interval := time.Duration(0)
	builder := NewBuilder(BuilderOptions{DeltaFlushInterval: &interval})
	latest := map[string]map[string]any{}
	order := []string{}
	accept := func(turn TurnProjection) {
		if _, exists := latest[turn.TurnID]; !exists {
			order = append(order, turn.TurnID)
		}
		latest[turn.TurnID] = contractUIView(turn)
	}
	for _, event := range fixture.Events {
		result, err := builder.OnEventWithError(Event{Type: event.Type, Payload: event.Payload, Timestamp: event.Timestamp})
		if err != nil {
			return err
		}
		switch value := result.(type) {
		case TurnProjection:
			accept(value)
		case PatchEnvelope:
			raw, _ := json.Marshal(value.Data["turn"])
			var turn TurnProjection
			if err := json.Unmarshal(raw, &turn); err != nil {
				return err
			}
			accept(turn)
		}
	}
	live := []map[string]any{}
	for _, id := range order {
		live = append(live, latest[id])
	}
	if !sameContractJSON(live, fixture.Expected) {
		return fmt.Errorf("live=%v want=%v", live, fixture.Expected)
	}
	history, err := BuildTurnsFromHistory(nil, contractStore(fixture.Records))
	if err != nil {
		return err
	}
	persisted := []map[string]any{}
	for _, turn := range history {
		persisted = append(persisted, contractUIView(turn))
	}
	if !sameContractJSON(persisted, fixture.Expected) {
		return fmt.Errorf("history=%v want=%v", persisted, fixture.Expected)
	}
	return nil
}

func TestSharedEventTerminalChildFixture(t *testing.T) {
	if err := checkEventContract(loadEventContract(t)); err != nil {
		t.Fatal(err)
	}
}

func TestSharedEventMutationsDetected(t *testing.T) {
	for _, mutation := range []string{"missing-loop", "delta-order", "terminal-reopen"} {
		t.Run(mutation, func(t *testing.T) {
			fixture := loadEventContract(t)
			if mutation == "missing-loop" {
				delete(fixture.Records[2], "loop_name")
			} else if mutation == "terminal-reopen" {
				fixture.Events[len(fixture.Events)-1].Type = "loop:turn"
				fixture.Events[len(fixture.Events)-1].Payload["turn_id"] = "phantom-turn"
			} else {
				fixture.Events[2], fixture.Events[3] = fixture.Events[3], fixture.Events[2]
				for _, event := range fixture.Events {
					if event.Type == "llm:response:done" && event.Payload["loop_name"] == "root" {
						delete(event.Payload, "content")
					}
				}
			}
			if err := checkEventContract(fixture); err == nil {
				t.Fatalf("%s escaped assertions", mutation)
			}
		})
	}
}
