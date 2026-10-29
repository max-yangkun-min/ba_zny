package loop

import (
	"context"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/hooks"
)

type descriptionTool struct{ input map[string]any }

func (t *descriptionTool) Call(_ context.Context, _, _, _ string, input map[string]any) ToolResult {
	t.input = input
	return ToolResult{Output: "ok"}
}
func (*descriptionTool) Close() error { return nil }

func TestCallDescriptionStaysInEventsAndOnlyInjectedFieldIsRemoved(t *testing.T) {
	for _, intentOnly := range []bool{true, false} {
		tool := &descriptionTool{}
		args := map[string]any{"description": "检索已选知识库", "query": "XQ-4827", "unexpected": true}
		result, recorded := callTool(context.Background(), tool, hooks.New(nil, nil), "s", "root", "lazy:search", "call", args, intentOnly)
		if result.IsError || recorded["description"] != args["description"] || args["description"] == nil {
			t.Fatal("description lost from event/history arguments")
		}
		_, passed := tool.input["description"]
		if passed == intentOnly || tool.input["query"] != "XQ-4827" || tool.input["unexpected"] != true {
			t.Fatalf("business input changed incorrectly: %v", tool.input)
		}
	}
}
