package loop

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type planSourceFixture struct{ *liveSourceFixture }

func (s planSourceFixture) ResolveModel(_ context.Context, lookup serverapi.Lookup) (serverapi.ModelConfig, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.unavailable {
		return serverapi.ModelConfig{}, errors.New("personal model unavailable")
	}
	var input struct {
		Model string `json:"model_override"`
	}
	_ = json.Unmarshal(lookup.Input, &input)
	provider := serverapi.Provider{Model: input.Model}
	if strings.HasPrefix(input.Model, "personal::") {
		provider.ModelAuthMode = llm.PersonalModelAuthMode
	}
	return serverapi.ModelConfig{Selection: input.Model, Provider: provider, Credential: serverapi.Credential{
		LLMAPIBase: "https://" + strings.ReplaceAll(input.Model, "::", "-") + ".example/v1", LLMAPIKey: input.Model + "-key",
		PlanLLMAPIBase: "https://platform-fast.example/v1", PlanLLMAPIKey: "platform-fast-key",
	}}, nil
}

type personalPlanCapture chan llm.Request

func (m personalPlanCapture) Complete(_ context.Context, r llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	m <- r
	return llm.Message{}, nil
}

func TestPlanReviewReadsCurrentLiveProviderForEveryRequest(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	requests := make(personalPlanCapture, 8)
	source := planSourceFixture{&liveSourceFixture{choice: "platform"}}
	spec := serverapi.RunSpec{Mode: "executing", Model: "platform", Provider: serverapi.Provider{Model: "platform"}, PlanProgressProvider: serverapi.Provider{Model: "platform-fast"}}
	credential := serverapi.Credential{LLMAPIBase: "https://platform.example/v1", LLMAPIKey: "platform-key", PlanLLMAPIBase: "https://platform-fast.example/v1", PlanLLMAPIKey: "platform-fast-key"}
	live := newLiveModel(requests, source, serverapi.Lookup{}, spec, credential)
	state := &runState{e: &Engine{Model: requests}, ctx: ctx, workCtx: ctx, model: live, spec: spec, credentials: credential,
		tool: &progressTool{plan: []byte("steps:\n- id: '1'\n  label: private-plan\n")}, messages: []any{map[string]any{"role": "user", "content": "private-conversation"}}}
	reviewer := state.startReview()
	defer reviewer.join(nil)
	for _, choice := range []string{"platform", "personal::a", "personal::b", "platform"} {
		source.mu.Lock()
		source.choice = choice
		source.mu.Unlock()
		if e := live.refresh(ctx); e != nil {
			t.Fatal(e)
		}
		reviewer.schedule("review")
		select {
		case request := <-requests:
			expectedModel, expectedBase, expectedKey := "platform-fast", credential.PlanLLMAPIBase, credential.PlanLLMAPIKey
			if strings.HasPrefix(choice, "personal::") {
				expectedModel = choice
				expectedBase = "https://" + strings.ReplaceAll(choice, "::", "-") + ".example/v1"
				expectedKey = choice + "-key"
				if request.ModelAuthMode != llm.PersonalModelAuthMode {
					t.Fatal("personal review lost restricted transport")
				}
			}
			if request.Model != expectedModel || request.URL != expectedBase || request.APIKey != expectedKey {
				t.Fatalf("choice=%s request=%+v", choice, request)
			}
			payload, _ := json.Marshal(request.Messages)
			if !strings.Contains(string(payload), "private-plan") || !strings.Contains(string(payload), "private-conversation") {
				t.Fatalf("review lost its own prompt: %s", payload)
			}
		case <-ctx.Done():
			t.Fatal("review request not delivered")
		}
	}
}

func TestPlanReviewCanStartAfterSwitchFromUnconfiguredPlatformTracker(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	requests := make(personalPlanCapture, 1)
	source := planSourceFixture{&liveSourceFixture{choice: "personal::a"}}
	spec := serverapi.RunSpec{Mode: "executing", Model: "platform"}
	live := newLiveModel(requests, source, serverapi.Lookup{}, spec, serverapi.Credential{})
	state := &runState{e: &Engine{Model: requests}, ctx: ctx, workCtx: ctx, model: live, spec: spec,
		tool: &progressTool{plan: []byte("steps:\n- id: '1'\n  status: pending\n")}}
	reviewer := state.startReview()
	defer reviewer.join(nil)
	reviewer.schedule("review")
	select {
	case r := <-requests:
		if r.ModelAuthMode != llm.PersonalModelAuthMode {
			t.Fatal("wrong reviewer")
		}
	case <-ctx.Done():
		t.Fatal("initial platform configuration permanently disabled personal review")
	}
}

type unavailablePlanSource struct {
	planSourceFixture
	failed chan struct{}
}

func (s unavailablePlanSource) ResolveModel(context.Context, serverapi.Lookup) (serverapi.ModelConfig, error) {
	close(s.failed)
	return serverapi.ModelConfig{}, errors.New("personal model deleted")
}

func TestPlanReviewDoesNotFallbackWhenLivePersonalSnapshotFails(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	requests := make(personalPlanCapture, 1)
	source := unavailablePlanSource{planSourceFixture: planSourceFixture{&liveSourceFixture{choice: "personal::deleted"}}, failed: make(chan struct{})}
	spec := serverapi.RunSpec{Mode: "executing", Model: "platform", PlanProgressProvider: serverapi.Provider{Model: "platform-fast"}}
	credential := serverapi.Credential{PlanLLMAPIBase: "https://platform.example/v1", PlanLLMAPIKey: "platform-key"}
	live := newLiveModel(requests, source, serverapi.Lookup{}, spec, credential)
	state := &runState{e: &Engine{Model: requests}, ctx: ctx, workCtx: ctx, model: live, spec: spec, credentials: credential,
		tool: &progressTool{plan: []byte("steps:\n- id: '1'\n  label: private\n")}}
	reviewer := state.startReview()
	reviewer.schedule("review")
	select {
	case <-source.failed:
	case <-ctx.Done():
		t.Fatal("snapshot was not resolved")
	}
	reviewer.join(nil)
	if len(requests) != 0 {
		t.Fatal("failed personal snapshot fell back to platform tracker")
	}
}
