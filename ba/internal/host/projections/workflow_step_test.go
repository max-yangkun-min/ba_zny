package projections

import (
	"encoding/json"
	"testing"
)

// workflow_step records (a skill's fixed flow) attach to the workflow:run call,
// mirroring Python tests/test_projection_workflow_step.py.
func workflowHistory(steps ...map[string]any) []map[string]any {
	entries := []map[string]any{{
		"id": "a1", "kind": "message", "loop_name": "root",
		"message": map[string]any{"role": "assistant", "content": "", "tool_calls": []any{
			map[string]any{"id": "tc1", "function": map[string]any{
				"name": "workflow:run", "arguments": `{"skill_id":"org/x","flow":"main"}`}},
		}},
	}}
	for _, data := range steps {
		entries = append(entries, map[string]any{"kind": "workflow_step", "loop_name": "root", "data": data})
	}
	return entries
}

func stepRecord(stepID, status, kind, output string, seq any) map[string]any {
	return map[string]any{"workflow_run_id": "r1", "tool_call_id": "tc1", "step_id": stepID,
		"desc": "步骤" + stepID, "step_kind": kind, "status": status, "output": output, "seq": seq}
}

func TestWorkflowStepsAttachToToolCallInOrder(t *testing.T) {
	turns, err := NewBuilder(BuilderOptions{}).FromHistory(workflowHistory(
		stepRecord("s1", "done", "step", "hi", json.Number("1")),
		stepRecord("s2", "cancelled", "agent", "", json.Number("2")),
	))
	if err != nil {
		t.Fatal(err)
	}
	steps := turns[0].ToolCalls[0].WorkflowSteps
	if len(steps) != 2 || steps[0].StepID != "s1" || steps[0].Output != "hi" || steps[1].Status != "cancelled" ||
		steps[1].StepKind != "agent" || steps[0].Seq == nil || *steps[0].Seq != 1 || steps[0].LogSeq != nil {
		t.Fatalf("steps=%+v", steps)
	}
	encoded, _ := json.Marshal(turns[0].ToolCalls[0])
	var wire map[string]any
	_ = json.Unmarshal(encoded, &wire)
	first := wire["workflow_steps"].([]any)[0].(map[string]any)
	if first["log_seq"] != nil || first["seq"].(float64) != 1 {
		t.Fatalf("wire step=%v", first)
	}
}

func TestWorkflowStepForUnknownCallIsIgnored(t *testing.T) {
	record := stepRecord("s1", "done", "step", "", "1") // a string is not an order
	record["tool_call_id"] = "missing"
	turns, err := NewBuilder(BuilderOptions{}).FromHistory(workflowHistory(record))
	if err != nil {
		t.Fatal(err)
	}
	if turns[0].ToolCalls[0].WorkflowSteps != nil {
		t.Fatalf("unexpected steps: %+v", turns[0].ToolCalls[0].WorkflowSteps)
	}
	encoded, _ := json.Marshal(turns[0].ToolCalls[0])
	var wire map[string]any
	_ = json.Unmarshal(encoded, &wire)
	if value, present := wire["workflow_steps"]; !present || value != nil {
		t.Fatalf("workflow_steps must serialize as null like Python: %v", wire)
	}
}

func TestWorkflowStepRecordWithParentTipIsAssociated(t *testing.T) {
	primary := map[string]struct{}{"a1": {}}
	if !associatedRuntimeRecord(map[string]any{"kind": "workflow_step", "parent_tip": "a1"}, primary, nil) {
		t.Fatal("a workflow_step appended off-chain by the Go runner must stay with its branch")
	}
	if associatedRuntimeRecord(map[string]any{"kind": "workflow_step", "parent_tip": "gone"}, primary, nil) {
		t.Fatal("a workflow_step of an abandoned branch must not leak in")
	}
}

func TestInterruptedWorkflowIsSettledFromItsEndRecord(t *testing.T) {
	// An interrupted flow writes workflow_run_ended(cancelled) and no tool result;
	// a REST rebuild must not leave the call running.
	entries := workflowHistory(stepRecord("s1", "cancelled", "step", "", json.Number("1")))
	entries = append(entries[:1], append([]map[string]any{{"kind": "workflow_run_started", "loop_name": "root",
		"data": map[string]any{"workflow_run_id": "r1", "tool_call_id": "tc1", "name": "技能「org/x」"}}}, entries[1:]...)...)
	entries = append(entries, map[string]any{"kind": "workflow_run_ended", "loop_name": "root",
		"data": map[string]any{"workflow_run_id": "r1", "status": "cancelled"}})
	turns, err := NewBuilder(BuilderOptions{}).FromHistory(entries)
	if err != nil {
		t.Fatal(err)
	}
	call := turns[0].ToolCalls[0]
	if call.Status != ToolCancelled || len(call.WorkflowSteps) != 1 {
		t.Fatalf("call=%+v", call)
	}
}
