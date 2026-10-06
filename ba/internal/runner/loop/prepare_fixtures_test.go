package loop

import (
	"context"
	"encoding/json"

	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

// Existing fixtures keep their per-field overrides while exercising the bundled admission.
func fixturePreparedRun(ctx context.Context, s fixturePreparation, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	var v serverapi.PreparedRun
	var err error
	if v.Spec, err = s.GetRunSpec(ctx, lookup); err != nil {
		return v, err
	}
	if v.Spec.SystemPrompt, err = s.RenderSystemSections(ctx, lookup, v.Spec); err != nil {
		return v, err
	}
	if lookup.Section == "context" {
		v.Atoms, err = s.LoadContextAtoms(ctx, lookup)
		return v, err
	}
	if v.Credential, err = s.GetCredential(ctx, lookup); err != nil {
		return v, err
	}
	if v.Env, err = s.ResolveToolEnv(ctx, lookup); err != nil {
		return v, err
	}
	keys := make([]string, 0, len(v.Env))
	for k := range v.Env {
		keys = append(keys, k)
	}
	lookup.EnvironmentKeys = &keys
	var input map[string]json.RawMessage
	if len(lookup.Input) > 0 {
		_ = json.Unmarshal(lookup.Input, &input)
	}
	if input == nil {
		input = map[string]json.RawMessage{}
	}
	for name, field := range map[string]json.RawMessage{"refs": v.Spec.Refs, "plugin_context": v.Spec.PluginContext, "topic_asset_refs": v.Spec.TopicAssetRefs, "topic_asset_note": v.Spec.TopicAssetNote} {
		if !lookup.Resume && len(field) > 0 {
			input[name] = field
		}
	}
	lookup.Input, _ = json.Marshal(input)
	if string(input["start_reason"]) == `"manual-compaction"` {
		return v, nil
	}
	if v.Configs, err = s.GetHookConfigs(ctx, lookup); err != nil {
		return v, err
	}
	v.Atoms, err = s.LoadContextAtoms(ctx, lookup)
	return v, err
}
func (s *bindingRaceServer) PrepareRun(ctx context.Context, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	return fixturePreparedRun(ctx, s, lookup)
}
func (s *changingTopicAssetServer) PrepareRun(ctx context.Context, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	return fixturePreparedRun(ctx, s, lookup)
}
func (s *credentialCaptureServer) PrepareRun(ctx context.Context, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	return fixturePreparedRun(ctx, s, lookup)
}
func (s *deletedAdmissionServer) PrepareRun(ctx context.Context, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	return fixturePreparedRun(ctx, s, lookup)
}
func (s fakeServer) PrepareRun(ctx context.Context, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	return fixturePreparedRun(ctx, s, lookup)
}
func (s *flakyServer) PrepareRun(ctx context.Context, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	return fixturePreparedRun(ctx, s, lookup)
}
func (s *handoffServer) PrepareRun(ctx context.Context, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	return fixturePreparedRun(ctx, s, lookup)
}
func (s hookChildServer) PrepareRun(ctx context.Context, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	return fixturePreparedRun(ctx, s, lookup)
}
func (s interruptedPostHookServer) PrepareRun(ctx context.Context, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	return fixturePreparedRun(ctx, s, lookup)
}
func (s *parentHookServer) PrepareRun(ctx context.Context, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	return fixturePreparedRun(ctx, s, lookup)
}
func (s payloadFixtureSource) PrepareRun(ctx context.Context, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	return fixturePreparedRun(ctx, s, lookup)
}
func (s pendingServeServer) PrepareRun(ctx context.Context, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	return fixturePreparedRun(ctx, s, lookup)
}
func (s responseContractServer) PrepareRun(ctx context.Context, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	return fixturePreparedRun(ctx, s, lookup)
}
func (s *s1ChangingOnceServer) PrepareRun(ctx context.Context, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	return fixturePreparedRun(ctx, s, lookup)
}
func (s s1HTTPModelServer) PrepareRun(ctx context.Context, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	return fixturePreparedRun(ctx, s, lookup)
}
func (s *s1MovingWorkspaceServer) PrepareRun(ctx context.Context, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	return fixturePreparedRun(ctx, s, lookup)
}
func (s s1PlanHookServer) PrepareRun(ctx context.Context, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	return fixturePreparedRun(ctx, s, lookup)
}
func (s sharedWorkspaceServer) PrepareRun(ctx context.Context, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	return fixturePreparedRun(ctx, s, lookup)
}
func (s strictImageServer) PrepareRun(ctx context.Context, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	return fixturePreparedRun(ctx, s, lookup)
}
func (s *unavailableHooksServer) PrepareRun(ctx context.Context, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	return fixturePreparedRun(ctx, s, lookup)
}
func (s validationServer) PrepareRun(ctx context.Context, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	return fixturePreparedRun(ctx, s, lookup)
}
func (s wakeHookServer) PrepareRun(ctx context.Context, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	return fixturePreparedRun(ctx, s, lookup)
}

type fixturePreparation interface {
	Server
	GetRunSpec(context.Context, serverapi.Lookup) (serverapi.RunSpec, error)
	ResolveToolEnv(context.Context, serverapi.Lookup) (map[string]string, error)
	LoadContextAtoms(context.Context, serverapi.Lookup) ([]serverapi.Atom, error)
	GetHookConfigs(context.Context, serverapi.Lookup) ([]json.RawMessage, error)
}
