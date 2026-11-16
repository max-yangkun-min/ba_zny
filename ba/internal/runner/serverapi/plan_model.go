package serverapi

import "github.com/blade-hq/blade-agent/ba/internal/runner/llm"

// PlanModel keeps every request carrying a personal conversation at its selected
// destination. Platform sessions retain their separately configured tracker.
func (s RunSpec) PlanModel(credential Credential) ModelConfig {
	if s.Provider.ModelAuthMode == llm.PersonalModelAuthMode {
		return ModelConfig{Selection: s.Model, Provider: s.Provider, Credential: credential}
	}
	return ModelConfig{Provider: s.PlanProgressProvider, Credential: Credential{
		LLMAPIBase: credential.PlanLLMAPIBase, LLMAPIKey: credential.PlanLLMAPIKey,
		LLMHeaders: credential.PlanLLMHeaders, LLMExtraBody: credential.PlanLLMExtraBody,
	}}
}
