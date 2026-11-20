package projections

import (
	"reflect"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/plan"
	"gopkg.in/yaml.v3"
)

func TestPlanStatusCompatibilityProducesLegacyStepsWithoutSyntheticSkills(t *testing.T) {
	content := PlanStatusCompatibility(plan.PlanDocument{Title: "Audit", Nodes: []plan.PlanNode{
		{ID: "stage", Label: "Review"},
		{ID: "read", ParentID: "stage", Label: "Read invoice", Status: plan.Done},
		{ID: "publish", Label: "Publish", Status: plan.Running},
	}})
	var legacy struct {
		Title, Objective string
		Steps            []map[string]string
	}
	if err := yaml.Unmarshal([]byte(content["plan_yaml"].(string)), &legacy); err != nil {
		t.Fatal(err)
	}
	want := []map[string]string{
		{"id": "1", "label": "Review · Read invoice", "status": "done"},
		{"id": "2", "label": "Publish", "status": "running"},
	}
	if legacy.Title != "Audit" || legacy.Objective != "Audit" || !reflect.DeepEqual(legacy.Steps, want) {
		t.Fatalf("unexpected legacy plan: %+v", legacy)
	}
}
