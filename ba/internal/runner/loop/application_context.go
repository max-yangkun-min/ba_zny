package loop

import (
	"bytes"
	"context"
	"encoding/json"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func (r *runState) applicationContext(ctx context.Context, input json.RawMessage) (atoms []serverapi.Atom, readErr error) {
	sources, err := serverapi.InputContextSources(input)
	if err != nil || len(sources) == 0 {
		return nil, err
	}
	ids := make([]string, 0, len(sources))
	for _, source := range sources {
		ids = append(ids, source.Source)
	}
	ctx, finish := r.e.Tracing.Start(ctx, "context.read.start", "context.read.end", r.lookup.SessionID, r.claim.Request.RunID, map[string]any{"source_ids": ids})
	defer func() {
		if readErr == nil {
			r.atoms = mergeContextAtoms(r.atoms, atoms)
		}
		status := "ok"
		failures := []map[string]string{}
		for _, atom := range atoms {
			if atom.Status != "unavailable" {
				continue
			}
			status = "unavailable"
			source := strings.TrimPrefix(atom.Name, "application-source:")
			failures = append(failures, map[string]string{"source_id": source, "error_code": atom.ErrorCode})
			if r.e.Logger != nil {
				r.e.Logger.Warn("application Context unavailable", "session_id", r.lookup.SessionID, "run_id", r.claim.Request.RunID, "source_id", source, "error_code", atom.ErrorCode)
			}
		}
		if readErr != nil {
			status = "error"
		}
		finish(map[string]any{"status": status, "failures": failures})
	}()
	if source, ok := r.e.Server.(interface {
		ApplicationAtoms(context.Context, serverapi.Lookup, string) ([]serverapi.Atom, error)
	}); ok {
		lookup := r.lookup
		lookup.Input = input
		return source.ApplicationAtoms(ctx, lookup, r.claim.Request.RunID)
	}
	atoms = make([]serverapi.Atom, 0, len(sources))
	for _, source := range sources {
		atoms = append(atoms, serverapi.ContextSourceUnavailable(source.Source))
	}
	return atoms, nil
}

// Keep values fetched by this owner across context-only preparation and
// compaction. A supplement updates this same atom set at its consumption point.
func preserveApplicationContext(fresh, current []serverapi.Atom) []serverapi.Atom {
	dynamic := []serverapi.Atom{}
	for _, atom := range current {
		origin := ""
		value := atom.Value
		if value == nil {
			value = atom.RetainedValue
		}
		if value != nil {
			if data, ok := value.Source["data"].(map[string]any); ok {
				origin, _ = data["context_source"].(string)
			}
		}
		if origin != "" || strings.HasPrefix(atom.Name, "application-source:") {
			dynamic = append(dynamic, atom)
		}
	}
	return mergeContextAtoms(fresh, dynamic)
}
func mergeContextAtoms(current, updates []serverapi.Atom) []serverapi.Atom {
	names := map[string]bool{}
	for _, atom := range updates {
		names[atom.Name] = true
	}
	result := make([]serverapi.Atom, 0, len(current)+len(updates))
	for _, atom := range current {
		if !names[atom.Name] {
			result = append(result, atom)
		}
	}
	return append(result, updates...)
}

// A recovered execution follows the last actually consumed source selection.
// An explicit [] disables reads; omission leaves the preceding selection alone.
// Context records preceding a failed user append are never selection evidence.
func (r *runState) applicationContextInput() json.RawMessage {
	selected := r.lookup.Input
	if !r.recovering && !r.resuming {
		return selected
	}
	for _, entry := range r.history.ActiveBranchEntries() {
		var message struct {
			Role string `json:"role"`
		}
		var requestID, runID string
		if entry.Kind != "message" || json.Unmarshal(entry.Message, &message) != nil || message.Role != "user" {
			continue
		}
		_ = json.Unmarshal(entry.Extra["client_request_id"], &requestID)
		_ = json.Unmarshal(entry.Extra["input_run_id"], &runID)
		sources, present := entry.Extra["context_sources"]
		if requestID == "" || runID != r.claim.Request.RunID || !present {
			continue
		}
		input := map[string]json.RawMessage{"context_sources": sources, "client_request_id": entry.Extra["client_request_id"]}
		for _, key := range []string{"received_at", "time_zone"} {
			if value, present := entry.Extra[key]; present {
				input[key] = value
			}
		}
		selected, _ = json.Marshal(input)
	}
	return selected
}

// Rebuild standard retained atoms from already-consumed journal values. This
// makes omission/explicit [] keep their existing Context meaning across a
// process restart and later compaction, without fetching a disabled source.
func applicationContextBaselines(history sessions.History) []serverapi.Atom {
	hasSource := false
	for _, entry := range history.Entries {
		if entry.Kind == "context" && bytes.Contains(entry.Extra["source"], []byte(`"context_source"`)) {
			hasSource = true
			break
		}
	}
	if !hasSource {
		return nil
	}
	consumed := map[string]bool{}
	for _, entry := range history.Entries {
		if entry.Kind != "message" || len(entry.Extra["client_request_id"]) == 0 || len(entry.Extra["input_run_id"]) == 0 {
			continue
		}
		var message struct {
			Role string `json:"role"`
		}
		var request, run string
		_ = json.Unmarshal(entry.Message, &message)
		_ = json.Unmarshal(entry.Extra["client_request_id"], &request)
		_ = json.Unmarshal(entry.Extra["input_run_id"], &run)
		if entry.Kind == "message" && message.Role == "user" && request != "" && run != "" {
			consumed[request] = true
		}
	}
	latest := map[string]serverapi.Atom{}
	for _, entry := range history.ActiveBranchEntries() {
		if entry.Kind != "context" {
			continue
		}
		var source map[string]any
		var data struct {
			Name    string         `json:"contribution_name"`
			Content any            `json:"full_content"`
			Display map[string]any `json:"display"`
			Order   int            `json:"order"`
			Update  string         `json:"update_format"`
		}
		if json.Unmarshal(entry.Extra["source"], &source) != nil || json.Unmarshal(entry.Extra["data"], &data) != nil {
			continue
		}
		origin, _ := source["data"].(map[string]any)
		request, _ := origin["input_request_id"].(string)
		if origin["context_source"] == nil || !consumed[request] || data.Name == "" {
			continue
		}
		latest[data.Name] = serverapi.Atom{Name: data.Name, Order: data.Order, Status: "unavailable", UnavailableRetention: "baseline", UpdateFormat: data.Update, InjectionPolicy: "refresh", RetainedValue: &serverapi.ContextValue{Source: source, Content: data.Content, Display: data.Display}}
	}
	result := make([]serverapi.Atom, 0, len(latest))
	for _, atom := range latest {
		result = append(result, atom)
	}
	return result
}
