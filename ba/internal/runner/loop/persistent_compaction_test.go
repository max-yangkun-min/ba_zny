package loop

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/compaction"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestPersistentCompactionAcrossFreshRuns(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	w, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	source, _ := json.Marshal(map[string]any{"role": "user", "content": strings.Repeat("old history ", 33333)})
	for _, entry := range []sessions.Entry{
		{Kind: "message", ID: "large", ParentID: "user-1", LoopName: "root", Message: source},
		{Kind: "message", ID: "low-usage", ParentID: "large", LoopName: "root", Message: json.RawMessage(`{"role":"assistant","content":"previous answer","_usage":{"prompt_tokens":30}}`)},
	} {
		if _, err := w.Append(context.Background(), entry); err != nil {
			t.Fatal(err)
		}
	}
	_ = w.Close()
	service := &liveSourceFixture{childServer: engine.Server.(childServer), choice: "test"}
	service.spec.Model = "test"
	service.spec.Provider.ContextWindow = 202752
	service.spec.Provider.MaxTokens = new(65536)
	service.spec.CompactionRatio = .75
	service.spec.BranchTip = "low-usage"
	engine.Server = service
	var counts [2][2]int
	var persisted [2]int
	var inputs [2]int
	var elapsed [2]time.Duration
	for run := range 2 {
		// A fresh Engine, liveModel, writer and image/projection caches simulate restart.
		fresh := &Engine{Redis: queue, Server: service, NewTools: engine.NewTools, Workspace: workspace, RunnerID: engine.RunnerID, UserLimit: engine.UserLimit}
		fresh.Model = steerTestModel(func(ctx context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
			if llm.CallIdentityFromContext(ctx).CallRole == "compaction" {
				counts[run][0]++
				return llm.Message{Role: "assistant", Content: "brief handoff"}, nil
			}
			counts[run][1]++
			_, budget := compaction.BudgetRequest(req, 202752)
			inputs[run] = budget.InputTokens
			messages, _ := json.Marshal(req.Messages)
			if !strings.Contains(string(messages), "brief handoff") || strings.Contains(string(messages), "old history") {
				t.Error("root request did not use persistent handoff")
			}
			return llm.Message{Role: "assistant", Content: "done", Usage: map[string]any{"prompt_tokens": 30}}, nil
		})
		claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: fmt.Sprintf("persistent-%d", run), Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"next task"`)}})
		started := time.Now()
		if err := fresh.Run(context.Background(), claim); err != nil {
			t.Fatal(err)
		}
		elapsed[run] = time.Since(started)
		history, err := sessions.ReadRootHistoryAt(workspace, "s1")
		if err != nil {
			t.Fatal(err)
		}
		found := false
		for _, entry := range history.Entries {
			if entry.Kind == "compaction" && entry.ID != "" {
				persisted[run]++
			}
			if entry.ID == "large" {
				found = true
			}
			if entry.ID == "large" && string(entry.Message) != string(source) {
				t.Fatal("original history changed")
			}
		}
		if !found {
			t.Fatal("original JSONL history missing")
		}
		service.spec.BranchTip = history.ActiveBranch
	}
	t.Logf("LLM calls [summary,chat]: run1=%v run2=%v; persistent compactions=%v; root input estimates=%v; fake-model run durations=%v", counts[0], counts[1], persisted, inputs, elapsed)
	if persisted[0] != 1 || persisted[1] != 1 || counts[0][0] == 0 || counts[1][0] != 0 || counts[0][1] != 1 || counts[1][1] != 1 {
		t.Fatalf("persistent reuse failed: counts=%v records=%v", counts, persisted)
	}
}

func TestRootFitHandsBackBeforeAnySummary(t *testing.T) {
	for _, loop := range []string{"root", "child"} {
		t.Run(loop, func(t *testing.T) {
			calls := 0
			source := &liveSourceFixture{choice: "test"}
			live := newLiveModel(steerTestModel(func(ctx context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
				calls++
				return llm.Message{Role: "assistant", Content: "brief summary"}, nil
			}), source, serverapi.Lookup{}, serverapi.RunSpec{Model: "test", Provider: serverapi.Provider{Model: "test", ContextWindow: 4096}}, serverapi.Credential{})
			ctx := llm.WithCallIdentity(context.Background(), llm.CallIdentity{LoopName: loop, CallRole: "main"})
			ctx = context.WithValue(ctx, persistentFitKey{}, true)
			_, err := live.Complete(ctx, llm.Request{Messages: []any{map[string]any{"role": "user", "content": strings.Repeat("history ", 4000)}}}, nil)
			if loop == "root" {
				if !errors.Is(err, errNeedsPersistentCompaction) || calls != 0 {
					t.Fatalf("root started ephemeral summary: calls=%d err=%v", calls, err)
				}
			} else if err != nil || calls < 2 {
				t.Fatalf("child lost Fit fallback: calls=%d err=%v", calls, err)
			}
		})
	}
}

// Switch while rendering the second step, after its pre-request auto check.
// This forces the root Fit handback instead of relying on watcher timing.
type switchAtRenderServer struct {
	liveSourceFixture
	renders int
	live    *liveModel
}

func (s *switchAtRenderServer) RenderSystemSections(ctx context.Context, l serverapi.Lookup, spec serverapi.RunSpec) (string, error) {
	s.mu.Lock()
	s.renders++
	if s.renders >= 2 {
		s.choice = "small"
	}
	live := s.live
	switched := s.renders >= 2
	s.mu.Unlock()
	// Deliver the same refresh performed by the model-change notification. Main
	// intentionally reuses a fresh snapshot instead of polling on every request.
	if switched && live != nil {
		if err := live.refresh(ctx); err != nil {
			return "", err
		}
	}
	return s.childServer.RenderSystemSections(ctx, l, spec)
}
func (s *switchAtRenderServer) PrepareRun(ctx context.Context, l serverapi.Lookup) (serverapi.PreparedRun, error) {
	return fixturePreparedRun(ctx, s, l)
}

func TestRootFitAfterModelSwitchPersists(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	w, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(map[string]any{"role": "user", "content": strings.Repeat("old history ", 5000)})
	_, err = w.Append(context.Background(), sessions.Entry{Kind: "message", ID: "large", ParentID: "user-1", LoopName: "root", Message: raw})
	if err != nil {
		t.Fatal(err)
	}
	_ = w.Close()
	service := &switchAtRenderServer{liveSourceFixture: liveSourceFixture{childServer: engine.Server.(childServer), choice: "large"}}
	service.spec.Model = "large"
	service.spec.Provider.Model = "large"
	service.spec.Provider.ContextWindow = 202752
	service.spec.CompactionRatio = .75
	service.spec.BranchTip = "large"
	service.spec.ToolNames["Read"] = "file_ops:Read"
	engine.Server = service
	summaries, chats := 0, 0
	engine.Model = steerTestModel(func(ctx context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
		if llm.CallIdentityFromContext(ctx).CallRole == "compaction" {
			summaries++
			return llm.Message{Role: "assistant", Content: "brief handoff"}, nil
		}
		chats++
		if chats == 1 {
			service.mu.Lock()
			service.live = ctx.Value(liveModelKey{}).(*liveModel)
			service.mu.Unlock()
			return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{orderedToolCall("switch", "Read", `{"file_path":"notes.txt"}`)}}, nil
		}
		if req.Model != "small" {
			t.Errorf("continued with %s", req.Model)
		}
		return llm.Message{Role: "assistant", Content: "done", Usage: map[string]any{"prompt_tokens": 30}}, nil
	})
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "model-switch", Kind: "start"})
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	records := 0
	var secondStep, compactSeq uint64
	steps := 0
	for _, entry := range history.Entries {
		if entry.Kind == "step_start" {
			steps++
			if steps == 2 {
				secondStep = entry.LogSeq
			}
		}

		if entry.Kind == "compaction" && entry.ID != "" {
			records++
			compactSeq = entry.LogSeq
		}
	}
	if summaries == 0 || chats != 2 || records != 1 || secondStep == 0 || compactSeq <= secondStep {
		t.Fatalf("switch did not persist: summaries=%d chats=%d records=%d", summaries, chats, records)
	}
}

type persistentBurstTool struct{ childTool }

func (persistentBurstTool) Call(context.Context, string, string, string, map[string]any) ToolResult {
	return ToolResult{Output: strings.Repeat("new tool result ", 30000)}
}

func TestPersistentCompactionOncePerRunWithLaterGrowth(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	w, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(map[string]any{"role": "user", "content": strings.Repeat("old history ", 33333)})
	_, err = w.Append(context.Background(), sessions.Entry{Kind: "message", ID: "large", ParentID: "user-1", LoopName: "root", Message: raw})
	if err != nil {
		t.Fatal(err)
	}
	_ = w.Close()
	service := &liveSourceFixture{childServer: engine.Server.(childServer), choice: "test"}
	service.spec.Model = "test"
	service.spec.Provider.ContextWindow = 202752
	service.spec.Provider.MaxTokens = new(65536)
	service.spec.CompactionRatio = .75
	service.spec.BranchTip = "large"
	service.spec.ToolNames["Read"] = "file_ops:Read"
	engine.Server = service
	engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return persistentBurstTool{}, nil
	}
	chats, summaries := 0, 0
	engine.Model = steerTestModel(func(ctx context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
		if llm.CallIdentityFromContext(ctx).CallRole == "compaction" {
			summaries++
			return llm.Message{Role: "assistant", Content: "brief handoff"}, nil
		}
		chats++
		if chats == 1 {
			return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{orderedToolCall("burst", "Read", `{"file_path":"notes.txt"}`)}}, nil
		}
		return llm.Message{Role: "assistant", Content: "done"}, nil
	})
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "growth", Kind: "start"})
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	records := 0
	for _, entry := range history.Entries {
		if (entry.Kind == "compaction" && entry.ID != "") || entry.Kind == "tool_result_archive" {
			records++
		}
	}
	if chats != 2 || summaries <= 3 || records != 1 {
		t.Fatalf("single-run auto cap or Fit fallback lost: chats=%d summaries=%d records=%d", chats, summaries, records)
	}
}

func TestCompactionRequestBuilderInitializesImageCacheBeforeTurn(t *testing.T) {
	engine, _, workspace, _ := childRunFixture(t, false)
	image, err := sessions.PrepareRunnerImage(workspace, "s1", imageFilterPNG("manual"))
	if err != nil {
		t.Fatal(err)
	}
	message, _ := json.Marshal(map[string]any{"role": "user", "content": []any{map[string]any{"type": "image_url", "image_url": map[string]any{"url": "/api/sessions/s1/media/" + image.AssetID}}}})
	spec := serverapi.RunSpec{SystemPrompt: "manual rules", Provider: serverapi.Provider{Model: "fixture", SupportsVision: true, ContextWindow: 202752}}
	state := &runState{e: engine, lookup: serverapi.Lookup{SessionID: "s1"}}
	build := state.compactionRequestBuilder(spec, serverapi.Credential{})
	request, err := build([]sessions.Entry{{Kind: "message", ID: "image", Message: message}})
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(request.Messages)
	if len(state.imageCache) != 1 || !strings.Contains(string(raw), "data:image/") || !strings.Contains(string(raw), "manual rules") {
		t.Fatalf("manual projection did not load image/system: cache=%d", len(state.imageCache))
	}
}
