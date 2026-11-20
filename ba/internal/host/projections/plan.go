package projections

import (
	"encoding/json"
	"slices"
	"strconv"

	"github.com/blade-hq/blade-agent/ba/internal/runner/plan"
	"gopkg.in/yaml.v3"
)

func PlanStatusCompatibility(content any) map[string]any {
	raw, _ := json.Marshal(content)
	var doc plan.PlanDocument
	if json.Unmarshal(raw, &doc) != nil {
		return planStatusContent(nil)
	}
	type step struct {
		ID     string              `yaml:"id"`
		Label  string              `yaml:"label"`
		Status plan.PlanLeafStatus `yaml:"status"`
	}
	statuses := make(map[string]any)
	legacy := struct {
		Title     string `yaml:"title"`
		Objective string `yaml:"objective"`
		Steps     []step `yaml:"steps"`
	}{Title: doc.Title, Objective: doc.Title}
	appendStep := func(label string, status plan.PlanLeafStatus) {
		id := strconv.Itoa(len(legacy.Steps) + 1)
		statuses[id] = status
		legacy.Steps = append(legacy.Steps, step{ID: id, Label: label, Status: status})
	}
	for _, node := range doc.Nodes {
		if node.ParentID != "" {
			continue
		}
		// Legacy YAML requires a skill on every step with children. Keep
		// the stage names on the flat list without inventing skill links.
		group := false
		for _, child := range doc.Nodes {
			if child.ParentID == node.ID {
				group = true
				appendStep(node.Label+" · "+child.Label, child.Status)
			}
		}
		if !group {
			appendStep(node.Label, node.Status)
		}
	}
	encoded, _ := yaml.Marshal(legacy)
	return map[string]any{"plan_yaml": string(encoded), "statuses": statuses}
}

func PlanFormat(turns []TurnProjection, graph bool) []TurnProjection {
	if graph {
		return turns
	}
	var result []TurnProjection
	for i, turn := range turns {
		cloned := false
		for j, block := range turn.Blocks {
			if block.Type != ContentPlanUpdate {
				continue
			}
			if result == nil {
				result = slices.Clone(turns)
			}
			if !cloned {
				result[i].Blocks = slices.Clone(turn.Blocks)
				cloned = true
			}
			block.Type, block.Content = ContentPlanStatus, PlanStatusCompatibility(block.Content)
			result[i].Blocks[j] = block
		}
	}
	if result != nil {
		return result
	}
	return turns
}

func LegacyPlanTasks(content map[string]any) []map[string]any {
	return tasksFromPlan(asString(content["plan_yaml"]))
}
