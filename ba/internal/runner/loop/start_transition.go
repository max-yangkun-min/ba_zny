package loop

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type startTransitionServer interface {
	PreviewStartTransition(context.Context, serverapi.Lookup) (serverapi.StartTransition, error)
	CommitStartFiles(context.Context, serverapi.Lookup) error
}

func applyStartTransition(ctx context.Context, handle *runner.RunHandle, server Server, lookup *serverapi.Lookup, spec *serverapi.RunSpec, history sessions.History) (bool, error) {
	var input struct {
		ModeOverride string          `json:"mode_override"`
		WhatIf       json.RawMessage `json:"whatif"`
	}
	if len(lookup.Input) == 0 {
		return false, nil
	}
	if err := json.Unmarshal(lookup.Input, &input); err != nil {
		return false, err
	}
	if input.ModeOverride == "" && (len(input.WhatIf) == 0 || string(input.WhatIf) == "null") {
		return false, nil
	}
	if spec.BranchTip != "" {
		history.ActiveBranch = spec.BranchTip
	}
	mode := "executing"
	for _, entry := range history.ActiveBranchEntries() {
		if sessions.IsPlanningEnter(entry) {
			mode = "planning"
			continue
		}
		if sessions.IsPlanningExit(entry) {
			mode = "executing"
			continue
		}
		if entry.Kind != "mode_change" {
			continue
		}
		var data struct {
			To string `json:"to"`
		}
		if json.Unmarshal(entry.Extra["data"], &data) == nil && data.To != "" {
			mode = data.To
		}
	}
	if (len(input.WhatIf) == 0 || string(input.WhatIf) == "null") && (input.ModeOverride == "" || input.ModeOverride == mode) {
		return false, nil
	}
	source, ok := server.(startTransitionServer)
	if !ok {
		return false, errors.New("runner start-transition service is unavailable")
	}
	preview, err := source.PreviewStartTransition(ctx, *lookup)
	if err != nil {
		return false, err
	}
	if history.ActiveBranch != preview.BranchTip {
		return false, errors.New("run preparation branch changed")
	}
	if mode != preview.FromMode {
		return false, errors.New("run preparation mode changed")
	}
	if input.ModeOverride != "" && preview.ToMode != input.ModeOverride {
		return false, errors.New("run preparation does not match the requested mode")
	}
	tip := history.ActiveBranch
	for _, entry := range preview.Records {
		if entry.Kind != "mode_change" && entry.Kind != "plan_status" && entry.Kind != "planning_summary" && entry.Kind != "mark_deprecated" {
			return false, errors.New("invalid start-transition record")
		}
		if entry.ID == "" {
			entry.ID = newID("prepare")
		}
		entry.ParentID = tip
		entry.LoopName = "root"
		written, err := handle.Append(ctx, entry)
		if err != nil {
			return false, err
		}
		if !sessions.IsDetachedAnnotation(entry.Kind) {
			tip = written.ID
		}
	}
	if len(input.WhatIf) > 0 && string(input.WhatIf) != "null" {
		if err := source.CommitStartFiles(ctx, *lookup); err != nil {
			return false, err
		}
	}
	spec.BranchTip = tip
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(lookup.Input, &fields); err != nil {
		return false, err
	}
	fields["branch_tip"], _ = json.Marshal(tip)
	encoded, err := json.Marshal(fields)
	lookup.Input = encoded
	return len(preview.Records) > 0, err
}
