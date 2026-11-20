package plan

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

func decodeMark(t *testing.T, raw string) PlanMarkInput {
	t.Helper()
	var input PlanMarkInput
	if err := json.Unmarshal([]byte(raw), &input); err != nil {
		t.Fatal(err)
	}
	return input
}

func TestPlanChangesPreserveTaskAndExecutionIdentity(t *testing.T) {
	input := PlanSetInput{NewID: "draft", Title: "Report", Nodes: []PlanNode{
		{ID: "stage", Label: "Research", Status: Failed},
		{ID: "sources", Label: "Sources", ParentID: "stage", Status: Done},
		{ID: "report", Label: "Report", DependsOn: []string{"stage"}},
	}}
	draft, err := ApplyPlanSet(nil, "planning", input)
	if err != nil || draft.Phase != Draft || draft.Nodes[0].Status != "" || draft.Nodes[1].Status != Pending {
		t.Fatalf("draft=%+v err=%v", draft, err)
	}
	approved, err := ApproveDraft(&draft, "draft", 1)
	if err != nil || approved.Phase != Executing || approved.Revision != 2 {
		t.Fatalf("approved=%+v err=%v", approved, err)
	}
	if _, err = ApproveDraft(&approved, "draft", 2); err != ErrStaleDraft {
		t.Fatalf("approved twice: %v", err)
	}
	input.NewID, input.Nodes[1].Status, input.Nodes[0].Status = "independent", "", ""
	independent, err := ApplyPlanSet(&draft, "executing", input)
	if err != nil || independent.PlanID != "independent" || independent.Revision != 1 || independent.Nodes[1].Status != Pending {
		t.Fatalf("draft implicitly reused: %+v err=%v", independent, err)
	}
	mark := decodeMark(t, `{"plan_id":"draft","updates":[
		{"id":"sources","status":"running","agent_ref":{"agent":"/root/reviewer","execution_id":"A","request_id":"1"}},
		{"id":"report","status":"running"}]}`)
	running, err := ApplyPlanMark(&approved, "executing", mark)
	if err != nil || running.Revision != 3 || running.Nodes[2].Status != Running || DeriveParentStatus(running.Nodes, "stage") != Running {
		t.Fatalf("parallel marks: %+v err=%v", running, err)
	}
	rebound, err := ApplyPlanMark(&running, "executing", decodeMark(t, `{"plan_id":"draft","updates":[
		{"id":"sources","agent_ref":{"agent":"/root/reviewer","execution_id":"B","request_id":"2"},"note":"new work"}]}`))
	if err != nil {
		t.Fatal(err)
	}
	for _, conflict := range []string{
		`{"id":"sources","status":"done","expected_execution_id":"A"}`,
		`{"id":"sources","status":"done","expected_request_id":"1"}`,
		`{"id":"stage","status":"done"}`,
		`{"id":"missing","status":"done"}`,
	} {
		mark = decodeMark(t, `{"plan_id":"draft","updates":[{"id":"report","status":"done"},`+conflict+`]}`)
		if _, err = ApplyPlanMark(&rebound, "executing", mark); err == nil || rebound.Nodes[2].Status != Running || rebound.Nodes[1].Note != "new work" {
			t.Fatalf("non-atomic failed batch %s, plan=%+v err=%v", conflict, rebound, err)
		}
	}
	edited, err := ApplyPlanSet(&rebound, "executing", input)
	if err != nil || edited.PlanID != rebound.PlanID || edited.Revision != 5 || edited.Nodes[2].Status != Running {
		t.Fatalf("edit lost leaf status: %+v err=%v", edited, err)
	}
	completed, err := ApplyPlanMark(&rebound, "executing", decodeMark(t, `{"plan_id":"draft","updates":[
		{"id":"sources","status":"failed","expected_execution_id":"B","expected_request_id":"2"},
		{"id":"report","status":"skipped"}]}`))
	if err != nil || completed.Phase != Completed || DeriveParentStatus(completed.Nodes, "stage") != Failed {
		t.Fatalf("terminal plan: %+v err=%v", completed, err)
	}
	next, err := ApplyPlanSet(&completed, "executing", input)
	if err != nil || next.PlanID != "independent" || next.Nodes[1].Status != Pending || next.Nodes[2].Status != Pending {
		t.Fatalf("completed task reused: %+v err=%v", next, err)
	}
	input.Replace = true
	replaced, err := ApplyPlanSet(&running, "executing", input)
	if err != nil || replaced.PlanID != "independent" || replaced.Revision != 1 || replaced.Nodes[2].Status != Pending {
		t.Fatalf("replacement reused revision/state: %+v err=%v", replaced, err)
	}
	if RenderContextAtom(&draft, "executing") != "" || RenderContextAtom(&completed, "executing") != "" || RenderContextAtom(&draft, "planning") == "" {
		t.Fatal("wrong plan visibility in Context")
	}
}

func TestPlanGraphValidation(t *testing.T) {
	for _, raw := range []string{
		`[]`,
		`[{"id":"^","label":"bad"}]`,
		`[{"id":"a","label":"a"},{"id":"a","label":"duplicate"}]`,
		`[{"id":"a","label":"a","parent_id":"missing"}]`,
		`[{"id":"a","label":"a","depends_on":["unknown"]}]`,
		`[{"id":"a","label":"a","depends_on":["a"]}]`,
		`[{"id":"a","label":"a","depends_on":["b"]},{"id":"b","label":"b","depends_on":["a"]}]`,
		`[{"id":"a","label":"a","depends_on":["child"]},{"id":"child","label":"child","parent_id":"a"}]`,
		`[{"id":"a","label":"a"},{"id":"child","label":"child","parent_id":"a","depends_on":["b"]},{"id":"b","label":"b","depends_on":["a"]}]`,
		`[{"id":"a","label":"a"},{"id":"b","label":"b","parent_id":"a"},{"id":"c","label":"c","parent_id":"b"}]`,
		`[{"id":"a","label":"a","note":"` + strings.Repeat("清", 201) + `"}]`,
	} {
		input := PlanSetInput{Title: "Graph", NewID: "graph"}
		if err := json.Unmarshal([]byte(raw), &input.Nodes); err != nil {
			t.Fatal(err)
		}
		if _, err := ApplyPlanSet(nil, "planning", input); err == nil {
			t.Fatalf("accepted invalid graph %s", raw)
		}
	}
}

func TestActivePlanTracksSelectedBranch(t *testing.T) {
	graph := func(id, parent string, revision int) sessions.Entry {
		entry := UpdateEntry(PlanDocument{PlanID: "p", Revision: revision})
		entry.ID, entry.ParentID = id, parent
		return entry
	}
	records := []sessions.Entry{{Kind: "message", ID: "before"}, graph("a", "before", 1), graph("b", "a", 2), graph("c", "a", 2), graph("d", "c", 3)}
	for tip, revision := range map[string]int{"before": 0, "a": 1, "b": 2, "d": 3, "": 0} {
		view := sessions.History{Entries: records, ActiveBranch: tip}
		doc := ActivePlanFromRecords(view.ActiveBranchEntries())
		if revision == 0 && doc != nil || revision > 0 && (doc == nil || doc.Revision != revision) {
			t.Fatalf("branch %q: %+v", tip, doc)
		}
	}
}

func TestPlanSchemasUseFrozenPositiveAllowlist(t *testing.T) {
	names := map[string]string{"Read": "file_ops:Read", "Ls": "file_ops:Ls", "Grep": "file_ops:Grep", "ReadSkill": "skill:ReadSkill", "AskUserQuestion": "builtin:AskUserQuestion",
		"Bash": "builtin:Bash", "Write": "file_ops:Write", "Agent": "fork:Agent", "ReadFromMCP": "mcp_fake:Read", "ExitPlanMode": "builtin:ExitPlanMode", "update_plan": "builtin:update_plan"}
	var defs []json.RawMessage
	for alias := range names {
		defs = append(defs, json.RawMessage(`{"type":"function","function":{"name":"`+alias+`"}}`))
	}
	for _, mode := range []string{"planning", "executing"} {
		tools, registered := InstallTools(mode, defs, names, nil)
		for _, schema := range tools {
			if !json.Valid(schema) {
				t.Fatalf("invalid schema: %s", schema)
			}
		}
		if registered["plan_set"] != SetTool || registered["ExitPlanMode"] != "" || registered["update_plan"] != "" {
			t.Fatalf("%s tool names=%v", mode, registered)
		}
		if mode == "planning" && (len(registered) != 6 || len(tools) != 6 || registered["ReadSkill"] != "skill:ReadSkill") {
			t.Fatalf("planning exposed the wrong tools: %v", registered)
		}
		if mode == "executing" && (registered["plan_mark"] != MarkTool || registered["Bash"] != "builtin:Bash") {
			t.Fatalf("executing tools=%v", registered)
		}
	}
}
