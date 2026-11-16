package compaction

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestFitRequestUsesTargetBudgetAndPreservesSource(t *testing.T) {
	model := &summaryModel{}
	output := 32000
	request := llm.Request{Model: "new-small", MaxTokens: &output, ExtraBody: map[string]any{"max_tokens": 32000, "custom": "keep"}, Messages: []any{
		map[string]any{"role": "system", "content": "task rules"},
		map[string]any{"role": "user", "content": strings.Repeat("原始历史", 10000)},
		map[string]any{"role": "assistant", "content": "completed earlier work"},
		map[string]any{"role": "user", "content": "LATEST_REQUEST"},
	}}
	before, _ := json.Marshal(request)
	fitted, err := FitRequest(context.Background(), request, 4096, model)
	if err != nil {
		t.Fatal(err)
	}
	after, _ := json.Marshal(request)
	if string(before) != string(after) {
		t.Fatal("source history or policy was mutated")
	}
	if *fitted.MaxTokens > 2048 || fitted.ExtraBody["max_tokens"] != *fitted.MaxTokens || model.calls < 2 {
		t.Fatal("target budget or proactive splitting missing")
	}
	raw, _ := json.Marshal(fitted.Messages)
	if !strings.Contains(string(raw), "LATEST_REQUEST") || !strings.Contains(string(raw), "task rules") || strings.Contains(string(raw), "原始历史") {
		t.Fatalf("bad projection: %s", raw)
	}
	for _, req := range model.requests {
		if req.Model != "new-small" || len(req.Tools) != 0 || req.MaxTokens == nil || *req.MaxTokens > 2048 {
			t.Fatal("summary used old policy or unbounded output")
		}
	}
}

func TestFitRequestRejectsFixedInstructionsThatCannotFit(t *testing.T) {
	model := &summaryModel{}
	_, err := FitRequest(context.Background(), llm.Request{ModelAuthMode: llm.PersonalModelAuthMode, Messages: []any{map[string]any{"role": "system", "content": strings.Repeat("instructions", 2000)}}}, 1024, model)
	if guidance := llm.SafeProviderErrorMessage(err); !strings.Contains(guidance, "1024 tokens") || !strings.Contains(guidance, "我的模型") || model.calls != 0 {
		t.Fatalf("expected actionable personal-model guidance without an upstream request, got %q (%d calls)", guidance, model.calls)
	}
}

func TestFitRequestKeepsOrdinaryOutputAllowance(t *testing.T) {
	output := 32000
	request := llm.Request{MaxTokens: &output, Messages: []any{map[string]any{"role": "user", "content": "hello"}}}
	fitted, err := FitRequest(context.Background(), request, 200000, &summaryModel{})
	if err != nil || *fitted.MaxTokens != output {
		t.Fatal("normal output policy regressed")
	}
}

func TestFitRequestDoesNotAddOutputLimitToOrdinaryProviderDefault(t *testing.T) {
	request := llm.Request{Messages: []any{map[string]any{"role": "user", "content": "hello"}}}
	fitted, err := FitRequest(context.Background(), request, 200000, &summaryModel{})
	if err != nil || fitted.MaxTokens != nil {
		t.Fatal("provider default output was silently capped")
	}
}

func TestSummarySplitReservesActualOutputBudget(t *testing.T) {
	for _, request := range []llm.Request{
		{MaxTokens: new(131072)},
		{ExtraBody: map[string]any{"max_tokens": 131072}},
		{ThinkingParams: map[string]any{"max_completion_tokens": 131072}},
	} {
		if !summaryNeedsSplit(request, strings.Repeat("a", 160000), summaryInstructions, 200000) {
			t.Fatal("input fits alone but not alongside the reserved summary output")
		}
	}
}

func TestSplitSummaryUsesWindowAndConfiguredOutputBudget(t *testing.T) {
	for _, limit := range []int{2048, 65536} {
		model := &summaryModel{}
		request := llm.Request{MaxTokens: &limit, ExtraBody: map[string]any{"max_completion_tokens": limit}}
		_, err := summarize(context.Background(), model, request, strings.Repeat("history ", 60000), summaryInstructions, 202752, 0)
		if err != nil {
			t.Fatal(err)
		}
		if model.calls < 2 {
			t.Fatal("fixture did not exercise split summaries")
		}
		for _, req := range model.requests {
			want := min(limit, 202752/8)
			if req.MaxTokens == nil || *req.MaxTokens != want || req.ExtraBody["max_completion_tokens"] != want {
				t.Fatalf("split budget=%v extra=%v want=%d", req.MaxTokens, req.ExtraBody, want)
			}
		}
	}
}

func TestFitSummaryBudgetRespectsSmallLimitAndProviderDefault(t *testing.T) {
	for _, limit := range []*int{nil, new(2048)} {
		model := &summaryModel{}
		request := llm.Request{MaxTokens: limit, Messages: []any{
			map[string]any{"role": "user", "content": strings.Repeat("历史", 400000)},
		}}
		if _, err := FitRequest(context.Background(), request, 202752, model); err != nil {
			t.Fatal(err)
		}
		if model.calls == 0 {
			t.Fatal("fixture did not need fitting")
		}
		want := 202752 / 8
		if limit != nil {
			want = *limit
		}
		for _, req := range model.requests {
			if req.MaxTokens == nil || *req.MaxTokens != want {
				t.Fatalf("summary budget=%v want=%d", req.MaxTokens, want)
			}
		}
	}
}

func TestBudgetUsesEffectiveOutputAndActualTools(t *testing.T) {
	for _, tc := range []struct {
		name    string
		request llm.Request
		output  int
	}{
		{name: "default", output: 4096},
		{name: "provider", request: llm.Request{MaxTokens: new(65536)}, output: 65536},
		{name: "thinking", request: llm.Request{MaxTokens: new(1000), ThinkingParams: map[string]any{"max_tokens": 65536}}, output: 65536},
		{name: "credential", request: llm.Request{ThinkingParams: map[string]any{"max_completion_tokens": 1000}, ExtraBody: map[string]any{"max_completion_tokens": 65536}}, output: 65536},
		{name: "clamped", request: llm.Request{ThinkingParams: map[string]any{"max_tokens": 400000}}, output: 101376},
	} {
		t.Run(tc.name, func(t *testing.T) {
			request := tc.request
			request.Messages = []any{map[string]any{"role": "system", "content": "current task rules"}, map[string]any{"role": "user", "content": "continue"}}
			request.Tools = []any{map[string]any{"type": "function", "function": map[string]any{"name": "Read", "description": strings.Repeat("tool definition ", 1000)}}}
			before, _ := json.Marshal(request)
			fitted, budget := BudgetRequest(request, 202752)
			if budget.OutputTokens != tc.output || budget.InputLimit != 202752-tc.output-10137 {
				t.Fatalf("budget=%+v", budget)
			}
			_, withoutTools := BudgetRequest(llm.Request{Messages: request.Messages}, 202752)
			if budget.InputTokens <= withoutTools.InputTokens || budget.FixedTokens <= withoutTools.FixedTokens {
				t.Fatal("actual tools not counted")
			}
			after, _ := json.Marshal(request)
			if string(before) != string(after) {
				t.Fatal("budget mutated original request")
			}
			if tc.name != "default" {
				effective := outputTokenBudget(serverapi.Provider{MaxTokens: fitted.MaxTokens, ThinkingParams: fitted.ThinkingParams}, fitted.ExtraBody)
				if effective != tc.output {
					t.Fatalf("wire output=%d want=%d", effective, tc.output)
				}
			}
		})
	}
}

func TestSplitSummaryPreservesSmallerOutputOverride(t *testing.T) {
	model := &summaryModel{}
	request := llm.Request{MaxTokens: new(65536), ExtraBody: map[string]any{"max_tokens": 4096}}
	if _, err := summarize(context.Background(), model, request, strings.Repeat("history ", 60000), summaryInstructions, 202752, 0); err != nil {
		t.Fatal(err)
	}
	if model.calls < 2 {
		t.Fatal("fixture did not split")
	}
	for _, req := range model.requests {
		if req.MaxTokens == nil || *req.MaxTokens > 4096 || req.ExtraBody["max_tokens"].(int) > 4096 {
			t.Fatal("split raised the configured output allowance")
		}
	}
}
