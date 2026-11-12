package compaction

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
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
	_, err := FitRequest(context.Background(), llm.Request{Messages: []any{map[string]any{"role": "system", "content": strings.Repeat("instructions", 2000)}}}, 1024, model)
	if err == nil || model.calls != 0 {
		t.Fatal("fixed budget overflow must be explicit without sending an invalid request")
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
