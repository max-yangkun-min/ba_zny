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
	var input runner.ChatInput
	if len(lookup.Input) == 0 {
		return false, nil
	}
	if err := json.Unmarshal(lookup.Input, &input); err != nil {
		return false, err
	}
	whatIf := len(input.WhatIf) > 0 && string(input.WhatIf) != "null"
	if input.ModeOverride == "" && !whatIf {
		return false, nil
	}
	if spec.BranchTip != "" {
		history.ActiveBranch = spec.BranchTip
	}
	tip := history.ActiveBranch
	mode := sessions.BranchMode(history.ActiveBranchEntries())
	var records []sessions.Entry
	var source startTransitionServer
	request := *lookup
	if whatIf {
		var ok bool
		source, ok = server.(startTransitionServer)
		if !ok {
			return false, errors.New("runner start-transition service is unavailable")
		}
		// The existing callback is only used for what-if validation and files.
		// Validate its branch without asking it to perform a mode transition.
		var fields map[string]json.RawMessage
		_ = json.Unmarshal(lookup.Input, &fields)
		delete(fields, "mode_override")
		request.Input, _ = json.Marshal(fields)
		preview, err := source.PreviewStartTransition(ctx, request)
		if err != nil {
			return false, err
		}
		if history.ActiveBranch != preview.BranchTip || mode != preview.FromMode {
			return false, errors.New("run preparation branch or mode changed")
		}
		for _, entry := range preview.Records {
			if entry.Kind != "mark_deprecated" {
				return false, errors.New("invalid what-if start-transition record")
			}
			records = append(records, entry)
		}
	}
	if input.ModeOverride != "" && input.ModeOverride != mode {
		records = append(records, sessions.ModeChangeEntry(mode, input.ModeOverride))
	}
	for _, entry := range records {
		if entry.ID == "" {
			entry.ID = newID("prepare")
		}
		entry.ParentID, entry.LoopName = tip, "root"
		written, err := handle.Append(ctx, entry)
		if err != nil {
			return false, err
		}
		if !sessions.IsDetachedAnnotation(entry.Kind) {
			tip = written.ID
		}
	}
	if whatIf {
		if err := source.CommitStartFiles(ctx, request); err != nil {
			return false, err
		}
	}
	spec.BranchTip = tip
	var fields map[string]json.RawMessage
	_ = json.Unmarshal(lookup.Input, &fields)
	fields["branch_tip"], _ = json.Marshal(tip)
	encoded, err := json.Marshal(fields)
	lookup.Input = encoded
	return len(records) > 0, err
}
