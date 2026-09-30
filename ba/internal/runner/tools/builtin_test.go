package tools

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type planEnvironment struct {
	fakeEnvironment
	exists bool
}

func (p *planEnvironment) Stat(_ context.Context, path string) (execution.FileInfo, error) {
	p.path = path
	return execution.FileInfo{Exists: p.exists}, p.fileErr
}

func TestQuestionAndPlanTools(t *testing.T) {
	result := askUserQuestion("ask-1", map[string]any{
		"questions": []any{map[string]any{"question": " 选哪个？ ", "options": []any{" A ", map[string]any{"label": "B", "description": "第二项"}}}},
	})
	if result.IsError || result.Pause["tool_call_id"] != "ask-1" {
		t.Fatalf("question result=%+v", result)
	}
	var payload map[string]any
	if err := json.Unmarshal([]byte(result.Output), &payload); err != nil || !strings.Contains(result.Output, `"question":"选哪个？"`) {
		t.Fatalf("normalized question=%s err=%v", result.Output, err)
	}
	bad := askUserQuestion("ask-2", map[string]any{"questions": []any{map[string]any{"question": "?", "options": []any{"only one"}}}})
	if !bad.IsError || !strings.Contains(bad.Output, "至少需要 2 个选项") || bad.Pause != nil {
		t.Fatalf("bad question=%+v", bad)
	}
	for _, tc := range []struct {
		name string
		spec serverapi.RunSpec
		path string
	}{
		{"sandbox", serverapi.RunSpec{CWD: "/workspace/project", WorkspaceRoot: "/workspace/project", Mode: "planning"}, "/workspace/project/PLAN.yaml"},
		{"daemon", serverapi.RunSpec{CWD: `C:\Users\alice\project`, WorkspaceRoot: `C:\Users\alice\project`, PathNamespace: "native", Mode: "planning"}, `C:\Users\alice\project\PLAN.yaml`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env := &planEnvironment{exists: true}
			d := &Dispatcher{spec: tc.spec, execution: env}
			args := map[string]any{"description": "提交计划"}
			result := d.Call(context.Background(), "root", "builtin:ExitPlanMode", "exit-1", args)
			if result.IsError || env.path != tc.path || !strings.Contains(result.Output, "old") ||
				result.Pause["name"] != "builtin:ExitPlanMode" || result.Pause["tool_call_id"] != "exit-1" ||
				result.Pause["arguments"].(map[string]any)["description"] != "提交计划" {
				t.Fatalf("plan=%+v path=%q", result, env.path)
			}
			env.exists = false
			result = d.Call(context.Background(), "root", "builtin:ExitPlanMode", "exit-1", args)
			if result.IsError || !strings.Contains(result.Output, "未找到 PLAN.yaml") || result.Pause == nil {
				t.Fatalf("missing plan=%+v", result)
			}
			env.fileErr = errors.New("daemon unavailable")
			result = d.Call(context.Background(), "root", "builtin:ExitPlanMode", "exit-1", args)
			if !result.IsError || !strings.Contains(result.Output, "plan_read_failed") || result.Pause != nil {
				t.Fatalf("unavailable plan=%+v", result)
			}
		})
	}
}

func TestQuestionRepairsUnescapedQuotesInSerializedArguments(t *testing.T) {
	result := askUserQuestion("ask-1", map[string]any{
		"questions": `[{"question":"选 "A" 还是 B？","options":["A","B"]}]`,
	})
	if result.IsError || result.Pause == nil {
		t.Fatalf("question repair failed: %+v", result)
	}
	var payload struct {
		Questions []struct {
			Question string `json:"question"`
		} `json:"questions"`
	}
	if err := json.Unmarshal([]byte(result.Output), &payload); err != nil ||
		len(payload.Questions) != 1 || payload.Questions[0].Question != `选 "A" 还是 B？` {
		t.Fatalf("normalized questions=%s err=%v", result.Output, err)
	}
}

func TestMCPEnrichmentOnlyForReceiptOrUIClaim(t *testing.T) {
	for _, output := range []string{"plain output", `{"ok":true}`, `{"output":"text"}`} {
		if needsMCPEnrichment(map[string]any{"output": output}) {
			t.Fatalf("ordinary Bash output requested MCP enrichment: %s", output)
		}
	}
	for _, output := range []string{`{"mcp2cliCall":{"toolName":"x","arguments":{}}}`, `{"_meta":{"ui":{"resourceUri":"ui://card"}}}`} {
		if !needsMCPEnrichment(map[string]any{"output": output}) {
			t.Fatalf("MCP output missed enrichment: %s", output)
		}
	}
}
