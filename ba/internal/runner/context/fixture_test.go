package context

import (
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type contextFixture struct {
	Source  map[string]any `json:"source"`
	Display map[string]any `json:"display"`
	Steps   []struct {
		Name     string           `json:"name"`
		Compact  bool             `json:"compact"`
		Atoms    []serverapi.Atom `json:"atoms"`
		Expected []map[string]any `json:"expected_records"`
		Messages []map[string]any `json:"expected_messages"`
	} `json:"steps"`
}

func loadContextFixture(t *testing.T) contextFixture {
	t.Helper()
	raw, err := os.ReadFile("../testdata/context_states.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture contextFixture
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	return fixture
}

func checkContextFixture(fixture contextFixture) error {
	history := sessions.History{}
	for _, step := range fixture.Steps {
		if step.Compact {
			history.Entries = append(history.Entries, sessions.Entry{ID: "summary", Kind: "compaction", ParentID: history.ActiveBranch, Message: json.RawMessage(`{"role":"assistant","content":"synthetic summary"}`)})
			history.ActiveBranch = "summary"
		}
		records, err := Project(step.Atoms, history)
		if err != nil {
			return err
		}
		if len(records) != len(step.Expected) {
			return fmt.Errorf("%s: got %d records, want %d", step.Name, len(records), len(step.Expected))
		}
		for i, record := range records {
			var data map[string]any
			if err := json.Unmarshal(record.Extra["data"], &data); err != nil {
				return err
			}
			got := map[string]any{}
			for key := range step.Expected[i] {
				got[key] = data[key]
			}
			if !reflect.DeepEqual(got, step.Expected[i]) {
				return fmt.Errorf("%s: data=%v want=%v", step.Name, got, step.Expected[i])
			}
			var message map[string]any
			if err := json.Unmarshal(record.Message, &message); err != nil {
				return err
			}
			var source map[string]any
			_ = json.Unmarshal(record.Extra["source"], &source)
			if !reflect.DeepEqual(source, fixture.Source) || !reflect.DeepEqual(data["display"], fixture.Display) {
				return fmt.Errorf("%s: source/display differs", step.Name)
			}
			if !reflect.DeepEqual(message, step.Messages[i]) {
				return fmt.Errorf("%s: message=%v want=%v", step.Name, message, step.Messages[i])
			}
			if message["role"] != "user" {
				return fmt.Errorf("context role=%v", message["role"])
			}
			record.ID = fmt.Sprintf("context-%d", len(history.Entries))
			record.ParentID = history.ActiveBranch
			history.Entries = append(history.Entries, record)
			history.ActiveBranch = record.ID
		}
	}
	return nil
}

func TestSharedContextStatesFixture(t *testing.T) {
	if err := checkContextFixture(loadContextFixture(t)); err != nil {
		t.Fatal(err)
	}
}

func TestSharedContextUnavailableMutationDetected(t *testing.T) {
	fixture := loadContextFixture(t)
	fixture.Steps[2].Atoms[0].Status = "absent"
	if err := checkContextFixture(fixture); err == nil {
		t.Fatal("Unavailable -> Absent mutation escaped assertions")
	}
}
