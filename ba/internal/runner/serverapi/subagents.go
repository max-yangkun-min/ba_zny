package serverapi

import (
	"context"
	"encoding/json"
	"time"
)

func (c *Client) ReplayState(ctx context.Context, lookup Lookup, update map[string]any) (json.RawMessage, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	gateway := *c
	gateway.baseURL = c.pluginURL
	var output struct {
		State json.RawMessage `json:"replay_state"`
	}
	err := gateway.post(ctx, "/api/internal/runner/replay-state", map[string]any{
		"session_id": lookup.SessionID, "user_id": lookup.UserID, "update": update,
	}, &output)
	return output.State, err
}

func (c *Client) ReplayChildren(ctx context.Context, lookup Lookup, sourceID string, create bool) (map[string]string, string, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	gateway := *c
	gateway.baseURL = c.pluginURL
	var output struct {
		Names    map[string]string `json:"names"`
		TargetID string            `json:"target_id"`
	}
	err := gateway.post(ctx, "/api/internal/runner/replay-children", map[string]any{
		"session_id": lookup.SessionID, "user_id": lookup.UserID, "source_id": sourceID, "create": create,
	}, &output)
	return output.Names, output.TargetID, err
}

func (c *Client) SubagentTool(ctx context.Context, lookup Lookup, tool string, arguments map[string]any) (json.RawMessage, error) {
	ctx, cancel := context.WithTimeout(ctx, 125*time.Second)
	defer cancel()
	gateway := *c
	gateway.baseURL = c.pluginURL
	var output json.RawMessage
	err := gateway.post(ctx, "/api/internal/runner/subagents/"+tool, map[string]any{
		"session_id": lookup.SessionID, "user_id": lookup.UserID, "arguments": arguments,
	}, &output)
	return output, err
}

func (c *Client) PrepareSubagent(ctx context.Context, input, output any) error {
	ctx, cancel := context.WithTimeout(ctx, 120*time.Second)
	defer cancel()
	return c.post(ctx, "/internal/runner/prepare-subagent", input, output)
}

func SubagentRosterAtom(content string) Atom {
	atom := Atom{Name: "subagents:roster", Order: 58, Status: "absent", UpdateFormat: "snapshot", InjectionPolicy: "refresh",
		Value: replacementValue("runtime-context", "subagents:roster", "snapshot", "子智能体", content)}
	if content != "" {
		atom.Status = "present"
	}
	return atom
}

func UnavailableSubagentRoster() Atom {
	observeReplacement("subagents:roster", "unavailable")
	return SubagentRosterAtom("子智能体列表暂不可用。请稍后重新查询。")
}

func (c *Client) SubagentRoster(ctx context.Context, lookup Lookup) (Atom, error) {
	call, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	gateway := *c
	gateway.baseURL = c.pluginURL
	var atom Atom
	err := gateway.post(call, "/api/internal/runner/subagents/roster", map[string]string{
		"session_id": lookup.SessionID, "user_id": lookup.UserID,
	}, &atom)
	if ctx.Err() != nil {
		return Atom{}, ctx.Err()
	}
	if err != nil {
		return UnavailableSubagentRoster(), nil
	}
	if atom.Status == "absent" {
		observeReplacement("subagents:roster", "ok_empty")
		return SubagentRosterAtom(""), nil
	}
	if atom.Status == "present" && atom.Value != nil {
		if content, ok := atom.Value.Content.(string); ok && content != "" {
			observeReplacement("subagents:roster", "ok_nonempty")
			return SubagentRosterAtom(content), nil
		}
	}
	return UnavailableSubagentRoster(), nil
}

func IsSubagentTool(name string) bool {
	switch name {
	case "builtin:spawn_agent", "builtin:send_message", "builtin:interrupt_agent", "builtin:wait":
		return true
	default:
		return false
	}
}

// StageSteers keeps answer recovery on the same durable AppendInput path as
// an ordinary running session, before the first model step drains commands.
func (c *Client) StageSteers(ctx context.Context, lookup Lookup, runID string) error {
	if c.pluginURL == "" {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	gateway := *c
	gateway.baseURL = c.pluginURL
	var result struct{}
	return gateway.post(ctx, "/api/internal/runner/stage-steers", map[string]string{
		"session_id": lookup.SessionID, "user_id": lookup.UserID, "run_id": runID,
	}, &result)
}
