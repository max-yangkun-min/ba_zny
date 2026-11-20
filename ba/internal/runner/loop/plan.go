package loop

import (
	"encoding/json"
	"slices"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	contextprojection "github.com/blade-hq/blade-agent/ba/internal/runner/context"
	"github.com/blade-hq/blade-agent/ba/internal/runner/plan"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func (r *runState) applyPlanTool(name, arguments string) ToolResult {
	history, err := r.handle.History()
	if err != nil {
		return ToolResult{Output: err.Error(), IsError: true}
	}
	history.ActiveBranch = r.branchTip
	current := plan.ActivePlanFromRecords(history.ActiveBranchEntries())
	var doc plan.PlanDocument
	decoder := json.NewDecoder(strings.NewReader(arguments))
	decoder.DisallowUnknownFields()
	switch name {
	case plan.SetTool:
		input := plan.PlanSetInput{NewID: newID("plan")}
		if err = decoder.Decode(&input); err == nil {
			doc, err = plan.ApplyPlanSet(current, r.spec.Mode, input)
		}
	case plan.MarkTool:
		var input plan.PlanMarkInput
		if err = decoder.Decode(&input); err == nil {
			doc, err = plan.ApplyPlanMark(current, r.spec.Mode, input)
		}
	}
	if err != nil {
		return ToolResult{Output: err.Error(), IsError: true}
	}
	receipt, _ := json.Marshal(map[string]any{"plan_id": doc.PlanID, "phase": doc.Phase, "revision": doc.Revision})
	return ToolResult{Output: string(receipt), AppendRecords: []sessions.Entry{plan.UpdateEntry(doc)}}
}

func planAtom(history sessions.History, mode string) serverapi.Atom {
	doc := plan.ActivePlanFromRecords(history.ActiveBranchEntries())
	content := plan.RenderContextAtom(doc, mode)
	atom := serverapi.Atom{Name: "session:plan", Order: 55, Status: "absent", UpdateFormat: "diff", InjectionPolicy: "refresh"}
	if content != "" {
		atom.Status = "present"
		atom.Value = &serverapi.ContextValue{Content: content, Source: map[string]any{"kind": "session", "key": "plan", "form": "diff"}, Display: map[string]any{"title": "当前计划"}}
	}
	return atom
}

func (r *runState) atomsWithPlan(history sessions.History) []serverapi.Atom {
	atoms := slices.DeleteFunc(slices.Clone(r.atoms), func(atom serverapi.Atom) bool { return atom.Name == "session:plan" })
	return append(atoms, planAtom(history, r.spec.Mode))
}

func (r *runState) refreshPlanContext() error {
	history, err := r.handle.History()
	if err != nil {
		return err
	}
	history.ActiveBranch = r.branchTip
	records, err := contextprojection.Project([]serverapi.Atom{planAtom(history, r.spec.Mode)}, history)
	if err != nil {
		return err
	}
	for _, record := range records {
		record.ParentID = r.branchTip
		written, err := r.handle.Append(r.ctx, record)
		if err != nil {
			return err
		}
		r.branchTip = written.ID
		if message, ok := entryModelMessage(written); ok {
			r.messages = append(r.messages, message)
		}
	}
	return nil
}
