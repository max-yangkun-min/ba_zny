package loop

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/redis/go-redis/v9"
)

type liveSourceFixture struct {
	childServer
	mu          sync.Mutex
	choice      string
	queries     []string
	unavailable bool
}

func (s *liveSourceFixture) ModelChoice(context.Context, serverapi.Lookup) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.unavailable {
		return "", errors.New("server restarting")
	}
	return s.choice, nil
}
func (s *liveSourceFixture) ResolveModel(_ context.Context, l serverapi.Lookup) (serverapi.ModelConfig, error) {
	var in struct {
		Model string `json:"model_override"`
	}
	_ = json.Unmarshal(l.Input, &in)
	s.mu.Lock()
	defer s.mu.Unlock()
	s.queries = append(s.queries, in.Model)
	return serverapi.ModelConfig{Selection: in.Model, Provider: serverapi.Provider{Model: in.Model, ContextWindow: 4096}, Credential: serverapi.Credential{LLMAPIBase: "http://new", LLMAPIKey: "new-key"}}, nil
}

type liveCallFixture struct {
	entered     chan string
	oldReturned chan struct{}
}

func (m liveCallFixture) Complete(ctx context.Context, r llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	m.entered <- r.Model
	if r.Model == "old" {
		<-ctx.Done()
		if m.oldReturned != nil {
			<-m.oldReturned
		}
		return llm.Message{Content: "stale answer"}, nil
	}
	return llm.Message{Content: "new answer"}, nil
}

func TestLiveSelectionCancelsAllModelCallsWithoutCancelingTools(t *testing.T) {
	s := &liveSourceFixture{choice: "old"}
	m := newLiveModel(liveCallFixture{entered: make(chan string, 4)}, s, serverapi.Lookup{}, serverapi.RunSpec{Model: "old", Provider: serverapi.Provider{Model: "old"}}, serverapi.Credential{})
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	base := m.base.(liveCallFixture)
	done := make(chan error, 2)
	for range 2 {
		go func() {
			msg, err := m.Complete(ctx, llm.Request{}, nil)
			if err == nil && msg.Content != "new answer" {
				err = errors.New("stale model result committed")
			}
			done <- err
		}()
	}
	for range 2 {
		select {
		case model := <-base.entered:
			if model != "old" {
				t.Fatal(model)
			}
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
	}
	s.mu.Lock()
	s.choice = "new"
	s.mu.Unlock()
	if err := m.refresh(ctx); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		select {
		case err := <-done:
			if err != nil {
				t.Fatal(err)
			}
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
	}
	if ctx.Err() != nil {
		t.Fatal("model selection canceled the tool context")
	}
}

func TestLiveSelectionDiscardsLateOldSuccessAndKeepsLastConfigDuringRestart(t *testing.T) {
	s := &liveSourceFixture{choice: "old"}
	release := make(chan struct{})
	calls := liveCallFixture{entered: make(chan string, 4), oldReturned: release}
	m := newLiveModel(calls, s, serverapi.Lookup{}, serverapi.RunSpec{Model: "old", Provider: serverapi.Provider{Model: "old"}}, serverapi.Credential{})
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	done := make(chan llm.Message, 1)
	go func() { msg, _ := m.Complete(ctx, llm.Request{}, nil); done <- msg }()
	<-calls.entered
	s.mu.Lock()
	s.choice = "new"
	s.mu.Unlock()
	_ = m.refresh(ctx)
	close(release)
	select {
	case msg := <-done:
		if msg.Content != "new answer" {
			t.Fatalf("old result escaped: %+v", msg)
		}
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	s.mu.Lock()
	s.unavailable = true
	s.mu.Unlock()
	config, _, err := m.snapshot(ctx)
	if err != nil || config.Provider.Model != "new" {
		t.Fatalf("server restart killed live config: %+v %v", config, err)
	}
}

func TestLiveSelectionCachesOnlyMatchingHistoryProjection(t *testing.T) {
	source := &liveSourceFixture{choice: "new"}
	summaries := 0
	base := steerTestModel(func(_ context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
		if req.Model != "new" {
			t.Error("unavailable model was used for fitting")
		}
		if len(req.Messages) > 1 {
			message, _ := req.Messages[1].(map[string]any)
			text, _ := message["content"].(string)
			if strings.HasPrefix(text, "<conversation>") {
				summaries++
				return llm.Message{Content: "preserved task and evidence"}, nil
			}
		}
		return llm.Message{Content: "new answer"}, nil
	})
	live := newLiveModel(base, source, serverapi.Lookup{}, serverapi.RunSpec{Model: "old", Provider: serverapi.Provider{Model: "old", ContextWindow: 200000}}, serverapi.Credential{})
	// This fixture deliberately supplies an old preparation snapshot.
	live.lastChecked = time.Time{}
	ctx := llm.WithCallIdentity(context.Background(), llm.CallIdentity{LoopName: "root"})
	request := llm.Request{Messages: []any{map[string]any{"role": "user", "content": strings.Repeat("long source ", 10000)}, map[string]any{"role": "user", "content": "current task"}}}
	if _, err := live.Complete(ctx, request, nil); err != nil {
		t.Fatal(err)
	}
	first := summaries
	if first == 0 {
		t.Fatal("large source was not fitted")
	}
	request.Messages = append(request.Messages, map[string]any{"role": "assistant", "content": "done"}, map[string]any{"role": "user", "content": "continue"})
	if _, err := live.Complete(ctx, request, nil); err != nil {
		t.Fatal(err)
	}
	if summaries != first {
		t.Fatal("unchanged history was summarized again")
	}
	request.Messages[0] = map[string]any{"role": "user", "content": strings.Repeat("different branch ", 10000)}
	if _, err := live.Complete(ctx, request, nil); err != nil {
		t.Fatal(err)
	}
	if summaries == first {
		t.Fatal("projection from another branch was reused")
	}
}

func TestLiveLargeHistorySummaryUsesModelBudget(t *testing.T) {
	for _, field := range []string{"max_tokens", "max_completion_tokens"} {
		t.Run(field, func(t *testing.T) {
			source := &liveSourceFixture{choice: "large"}
			summaries, answers := 0, 0
			base := steerTestModel(func(ctx context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
				if llm.CallIdentityFromContext(ctx).CallRole == "compaction" {
					summaries++
					if req.MaxTokens == nil || *req.MaxTokens <= 4096 {
						return llm.Message{Content: "unfinished handoff", FinishReason: "length"}, nil
					}
					if *req.MaxTokens > 202752/8 || req.ExtraBody[field] != *req.MaxTokens {
						t.Fatalf("summary output exceeds window reserve or extra body overrides it: %+v", req)
					}
					return llm.Message{Content: "complete task handoff", FinishReason: "stop"}, nil
				}
				raw, _ := json.Marshal(req.Messages)
				latest := "current task"
				if answers > 0 {
					latest = "next task"
				}
				if !strings.Contains(string(raw), "complete task handoff") || !strings.Contains(string(raw), latest) || strings.Contains(string(raw), "历史") {
					t.Fatal("ordinary model did not receive the fitted handoff and current input")
				}
				if req.MaxTokens == nil || *req.MaxTokens != 65536 || req.ExtraBody[field] != 65536 {
					t.Fatal("summary output policy changed ordinary model output")
				}
				answers++
				return llm.Message{Content: "task completed", FinishReason: "stop"}, nil
			})
			newModel := func() *liveModel {
				return newLiveModel(base, source, serverapi.Lookup{}, serverapi.RunSpec{Model: "large", Provider: serverapi.Provider{
					Model: "large", ContextWindow: 202752, MaxTokens: new(65536), MaxTokensField: field,
				}}, serverapi.Credential{LLMExtraBody: map[string]any{field: 65536}})
			}
			request := llm.Request{Messages: []any{
				map[string]any{"role": "user", "content": strings.Repeat("历史", 270000)},
				map[string]any{"role": "user", "content": "current task"},
			}}
			before, _ := json.Marshal(request)
			ctx := llm.WithCallIdentity(context.Background(), llm.CallIdentity{LoopName: "root"})
			live := newModel()
			if _, err := live.Complete(ctx, request, nil); err != nil {
				t.Fatalf("summary truncation prevented ordinary model call: %v", err)
			}
			first := summaries
			if first == 0 || answers != 1 {
				t.Fatalf("summaries=%d answers=%d", summaries, answers)
			}
			after, _ := json.Marshal(request)
			if string(before) != string(after) {
				t.Fatal("model-local fitting changed source history")
			}
			request.Messages = append(request.Messages, map[string]any{"role": "user", "content": "next task"})
			if _, err := live.Complete(ctx, request, nil); err != nil || summaries != first {
				t.Fatalf("next input did not reuse completed projection: summaries=%d err=%v", summaries, err)
			}
			if _, err := newModel().Complete(ctx, request, nil); err != nil || summaries <= first || answers != 3 {
				t.Fatalf("fresh run could not rebuild projection: summaries=%d answers=%d err=%v", summaries, answers, err)
			}
		})
	}
}

func TestLiveSelectionDuringSummaryRestartsWithNewCredentials(t *testing.T) {
	source := &liveSourceFixture{choice: "old"}
	entered := make(chan struct{})
	oldCalls, newCalls := 0, 0
	base := steerTestModel(func(ctx context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
		if req.Model == "old" {
			oldCalls++
			close(entered)
			<-ctx.Done()
			return llm.Message{Content: "late old summary"}, nil
		}
		newCalls++
		if req.Model != "new" || req.URL != "http://new" || req.APIKey != "new-key" {
			t.Error("summary retained unavailable provider credentials")
		}
		return llm.Message{Content: "new summary and answer"}, nil
	})
	live := newLiveModel(base, source, serverapi.Lookup{}, serverapi.RunSpec{Model: "old", Provider: serverapi.Provider{Model: "old", ContextWindow: 2048}}, serverapi.Credential{LLMAPIBase: "http://old", LLMAPIKey: "old-key"})
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	result := make(chan error, 1)
	go func() {
		_, err := live.Complete(ctx, llm.Request{Messages: []any{map[string]any{"role": "user", "content": strings.Repeat("large source ", 10000)}}}, nil)
		result <- err
	}()
	select {
	case <-entered:
	case <-ctx.Done():
		t.Fatal("summary did not start")
	}
	source.mu.Lock()
	source.choice = "new"
	source.mu.Unlock()
	if err := live.refresh(ctx); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-result:
		if err != nil {
			t.Fatal(err)
		}
	case <-ctx.Done():
		t.Fatal("old summary prevented switching")
	}
	if oldCalls != 1 || newCalls < 2 {
		t.Fatalf("old=%d new=%d", oldCalls, newCalls)
	}
}

func TestFreshPreparedModelAvoidsFirstChoiceQuery(t *testing.T) {
	source := &liveSourceFixture{choice: "new"}
	live := newLiveModel(nil, source, serverapi.Lookup{}, serverapi.RunSpec{StartReason: "user", Model: "prepared", Provider: serverapi.Provider{Model: "prepared"}}, serverapi.Credential{})
	config, _, err := live.snapshot(context.Background())
	if err != nil || config.Selection != "prepared" {
		t.Fatalf("fresh preparation was reloaded: %+v %v", config, err)
	}
	live.lastChecked = time.Time{}
	config, _, err = live.snapshot(context.Background())
	if err != nil || config.Selection != "new" {
		t.Fatalf("stale preparation was not refreshed: %+v %v", config, err)
	}
}

func TestLiveWatchCatchesPreSubscribeModelChange(t *testing.T) {
	mini := miniredis.RunT(t)
	client := redis.NewClient(&redis.Options{Addr: mini.Addr()})
	defer client.Close()

	source := &liveSourceFixture{choice: "switched-before-subscribe"}
	live := newLiveModel(nil, source, serverapi.Lookup{SessionID: "s1"}, serverapi.RunSpec{
		StartReason: "user",
		Model:       "prepared",
		Provider:    serverapi.Provider{Model: "prepared"},
	}, serverapi.Credential{})
	live.redis = client
	_, changed, err := live.snapshot(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go live.watch(ctx)
	select {
	case <-changed:
	case <-time.After(2 * time.Second):
		t.Fatal("watch did not catch model switch that occurred before subscribe")
	}
	config, _, err := live.snapshot(context.Background())
	if err != nil || config.Selection != "switched-before-subscribe" {
		t.Fatalf("expected switched-before-subscribe, got %+v %v", config, err)
	}
}

func TestLiveSelectionRebuildsMessagesOnlyForChangedProjection(t *testing.T) {
	source := &liveSourceFixture{choice: "model"}
	provider := serverapi.Provider{Model: "model", ContextWindow: 4096}
	calls, builds := 0, 0
	base := steerTestModel(func(_ context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
		calls++
		if got := req.PayloadImageRefs["inline"]; calls <= 2 && got != "" || calls == 3 && got != "/media/image" {
			t.Fatalf("request %d carried image reference %q", calls, got)
		}
		return llm.Message{Content: "ok"}, nil
	})
	live := newLiveModel(base, source, serverapi.Lookup{}, serverapi.RunSpec{Model: "model", Provider: provider, StartReason: "user"}, serverapi.Credential{})
	request := llm.Request{Messages: []any{map[string]any{"role": "user", "content": "look at this"}}}
	projection := modelMessages{messageOptions(provider, ""), func(req *llm.Request, p serverapi.Provider, apiBase string) error {
		builds++
		if !p.MessageOptions(apiBase).SupportsVision {
			t.Fatal("message rebuild used the old image policy")
		}
		req.Messages = append([]any(nil), request.Messages...)
		req.PayloadImageRefs = map[string]string{"inline": "/media/image"}
		return nil
	}}
	ctx := context.WithValue(context.Background(), modelMessagesKey{}, projection)
	for range 2 {
		if _, err := live.Complete(ctx, request, nil); err != nil {
			t.Fatal(err)
		}
		request.Messages = append(request.Messages, map[string]any{"role": "assistant", "content": "step"})
	}
	if builds != 0 || len(live.projections) != 0 {
		t.Fatalf("ordinary steps ran %d rebuilds and stored %d fitted projections", builds, len(live.projections))
	}
	live.config.Provider.SupportsVision = true
	if _, err := live.Complete(ctx, request, nil); err != nil || builds != 1 {
		t.Fatalf("changed image policy ran %d rebuilds, err=%v", builds, err)
	}
}

func TestPreparedModelToolsKeepProviderBytes(t *testing.T) {
	definitions := []json.RawMessage{json.RawMessage(`{"type":"function","function":{"parameters":{"z":1e2,"a":"<中文>"},"name":"test"}}`)}
	var previous any
	if err := json.Unmarshal(definitions[0], &previous); err != nil {
		t.Fatal(err)
	}
	before, _ := json.Marshal([]any{previous})
	tools, tokens := llm.PrepareTools(definitions)
	after, err := json.Marshal(tools)
	if err != nil || string(after) != string(before) || tokens == 0 {
		t.Fatalf("prepared tools=%s, previous=%s, tokens=%d, err=%v", after, before, tokens, err)
	}
}
