package tools

import (
	"context"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type workflowExecution struct{ backgroundExecution }

func (*workflowExecution) Execute(_ context.Context, _ execution.Command, output func([]byte)) (execution.CommandResult, error) {
	output([]byte("[workflow] 步骤 s1:写报告(子智能体)\n"))
	output([]byte("[workflow]  └ 输出: 完成\n"))
	output([]byte(strings.Repeat("ordinary output\n", 1000)))
	code := 0
	return execution.CommandResult{ExitCode: &code}, nil
}

func TestWorkflowLiveStepsMatchArchivedResult(t *testing.T) {
	d := &Dispatcher{spec: serverapi.RunSpec{RuntimeType: "sandbox", CWD: "/root/workspace"}, execution: &workflowExecution{}}
	var events []map[string]any
	result := d.ExecuteWorkflow(context.Background(), serverapi.WorkflowRun{RunID: "go-test", Command: "python3 main.py"},
		"demo", func(event map[string]any) { events = append(events, event) })
	if result.IsError || len(events) != 2 {
		t.Fatalf("result=%+v events=%+v", result, events)
	}
	if events[0]["event"] != "step" || events[0]["step_id"] != "s1" || events[0]["desc"] != "写报告" || events[0]["kind"] != "agent" {
		t.Fatalf("step event=%+v", events[0])
	}
	if events[1]["event"] != "log" || events[1]["text"] != " └ 输出: 完成" {
		t.Fatalf("log event=%+v", events[1])
	}
	if !strings.Contains(result.Output, "[workflow] 步骤 s1:写报告(子智能体)\n[workflow]  └ 输出: 完成") {
		t.Fatalf("archived workflow lines missing: %q", result.Output)
	}
}
