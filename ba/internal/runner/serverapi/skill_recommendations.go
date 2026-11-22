package serverapi

import (
	"context"
	"log/slog"
	"time"
)

type SkillRecommendationInput struct {
	IsRoot          bool          `json:"is_root"`
	Frozen          bool          `json:"frozen"`
	RegistryAllowed bool          `json:"registry_allowed"`
	BashDisabled    bool          `json:"bash_disabled"`
	InputKind       string        `json:"input_kind"`
	StartReason     string        `json:"start_reason"`
	SearchQuery     string        `json:"search_query"`
	DisplayQuery    string        `json:"display_query"`
	PriorValue      *ContextValue `json:"prior_value"`
}

func SkillRecommendationAtom(status string) Atom {
	return Atom{Name: "skill-recommendations", Order: 565, Status: status,
		UpdateFormat: "snapshot", InjectionPolicy: "refresh", UnavailableRetention: "baseline"}
}

func (c *Client) skillRecommendations(ctx context.Context, lookup Lookup, input *SkillRecommendationInput) (Atom, error) {
	if input == nil || !input.IsRoot || input.Frozen ||
		input.StartReason == "manual-compaction" || input.StartReason == "replay" {
		return Atom{}, nil
	}
	child, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	gateway := *c
	gateway.baseURL = c.pluginURL
	var atom Atom
	err := gateway.post(child, "/api/internal/runner/skill-recommendations", struct {
		SessionID     string `json:"session_id"`
		UserID        string `json:"user_id"`
		RegistryToken string `json:"registry_token,omitempty"`
		*SkillRecommendationInput
	}{lookup.SessionID, lookup.UserID, lookup.RegistryToken, input}, &atom)
	if ctx.Err() != nil {
		return Atom{}, ctx.Err()
	}
	if err != nil {
		slog.Warn("skill recommendations unavailable", "session_id", lookup.SessionID)
		atom = SkillRecommendationAtom("unavailable")
		atom.ErrorCode = "skill-recommendations-failed"
	}
	return atom, nil
}
