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
	history, err := NewBuilder(BuilderOptions{}).ProjectHistory(HistoryInput{Entries: fixture.Records})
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
	fixture := loadEventContract(t)
	delete(fixture.Records[2], "loop_name")
	if err := checkEventContract(fixture); err == nil {
		t.Fatal("lost child loop escaped assertions")
	}
}
