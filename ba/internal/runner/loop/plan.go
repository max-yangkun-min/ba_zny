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

func planAtom(branch []sessions.Entry, mode string) serverapi.Atom {
	doc := plan.ActivePlanFromRecords(branch)
	content := plan.RenderContextAtom(doc, mode)
	atom := serverapi.Atom{Name: "session:plan", Order: 55, Status: "absent", UpdateFormat: "diff", InjectionPolicy: "refresh"}
	if content != "" {
		atom.Status = "present"
		atom.Value = &serverapi.ContextValue{Content: content, Source: map[string]any{"kind": "session", "key": "plan", "form": "diff"}, Display: map[string]any{"title": "当前计划"}}
	}
	return atom
}

func modeAtom(branch []sessions.Entry, spec serverapi.RunSpec) serverapi.Atom {
	atom := serverapi.Atom{Name: "session:mode", Order: 54, Status: "absent", UpdateFormat: "snapshot", InjectionPolicy: "refresh"}
	var content string
	if spec.Mode == "planning" && !spec.Headless {
		var allowed []string
		for _, alias := range []string{"Read", "Ls", "Grep", "ReadSkill", "AskUserQuestion", "plan_set"} {
			if name := spec.ToolNames[alias]; name != "" && plan.AllowsTool("planning", name) {
				allowed = append(allowed, alias)
			}
		}
		content = "当前处于规划模式。修改和执行类工具暂不可用。"
		if len(allowed) > 0 {
			content += "本会话可用的工具有 " + strings.Join(allowed, "、") + "。"
		}
		content += "用户在对话里说开始执行时仍保持规划模式，草稿就绪后请提醒用户点击「确认并开始执行」。"
	} else {
		for _, entry := range branch {
			if entry.LoopName != "" && entry.LoopName != "root" {
				continue
			}
			if sessions.IsPlanningEnter(entry) || sessions.IsPlanningExit(entry) || isModeContext(entry) {
				content = "当前处于执行模式。已恢复本会话允许的执行类工具，可按工具定义继续执行。"
				break
			}
		}
	}
	if content != "" {
		atom.Status = "present"
		atom.Value = &serverapi.ContextValue{Content: content, Source: map[string]any{"kind": "session", "key": "mode", "form": "snapshot"}, Display: map[string]any{"title": "当前模式"}}
	}
	return atom
}

func isModeContext(entry sessions.Entry) bool {
	if entry.Kind != "context" {
		return false
	}
	var source struct{ Kind, Key string }
	return json.Unmarshal(entry.Extra["source"], &source) == nil && source.Kind == "session" && source.Key == "mode"
}

func (r *runState) atomsWithPlan(history sessions.History) []serverapi.Atom {
	atoms := slices.DeleteFunc(slices.Clone(r.atoms), func(atom serverapi.Atom) bool {
		return atom.Name == "session:plan" || atom.Name == "session:mode"
	})
	branch := history.ActiveBranchEntries()
	return append(atoms, modeAtom(branch, r.spec), planAtom(branch, r.spec.Mode))
}

func (r *runState) refreshPlanContext() error {
	history, err := r.handle.History()
	if err != nil {
		return err
	}
	history.ActiveBranch = r.branchTip
	records, err := contextprojection.Project([]serverapi.Atom{planAtom(history.ActiveBranchEntries(), r.spec.Mode)}, history)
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
