package serverapi

import (
	"context"
	"encoding/json"
)

// ContextSource references a source already authorized in this session. Its
// arguments identify the original business objects; fetched values are dynamic.
type ContextSource struct {
	Source    string         `json:"source"`
	Arguments map[string]any `json:"arguments,omitempty"`
}

func InputContextSources(input json.RawMessage) ([]ContextSource, error) {
	var value struct {
		Sources []ContextSource `json:"context_sources"`
	}
	if len(input) == 0 {
		return nil, nil
	}
	err := json.Unmarshal(input, &value)
	return value.Sources, err
}

func ContextSourceUnavailable(source string) Atom {
	return Atom{Name: "application-source:" + source, Order: 57, Status: "unavailable", ErrorCode: "application_context_unavailable", UnavailableRetention: "none", InjectionPolicy: "refresh", UpdateFormat: "diff"}
}

// ApplicationAtoms runs only at an admitted input's consumption boundary.
// Inputs without sources never make an additional RPC.
func (c *Client) ApplicationAtoms(ctx context.Context, lookup Lookup, executionID string) ([]Atom, error) {
	sources, err := InputContextSources(lookup.Input)
	if err != nil || len(sources) == 0 {
		return nil, err
	}
	var result struct {
		Atoms []Atom `json:"atoms"`
	}
	gateway := *c
	gateway.baseURL = c.pluginURL
	err = gateway.post(ctx, "/api/internal/runner/application-context", map[string]any{"session_id": lookup.SessionID, "user_id": lookup.UserID, "input": lookup.Input, "execution_id": executionID}, &result)
	if err != nil {
		for _, source := range sources {
			result.Atoms = append(result.Atoms, ContextSourceUnavailable(source.Source))
		}
		return result.Atoms, nil
	}
	return result.Atoms, nil
}
