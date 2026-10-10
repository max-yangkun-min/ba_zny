package tools

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type flowExecution struct {
	backgroundExecution
	got execution.Command
}

func (e *flowExecution) Execute(_ context.Context, cmd execution.Command, output func([]byte)) (execution.CommandResult, error) {
	e.got = cmd
	output([]byte("out\n"))
	output([]byte("warn\n"))
	code := 2
	return execution.CommandResult{ExitCode: &code}, nil
}

func TestRunFlowCommandUsesWorkspaceEnvAndCombinedOutput(t *testing.T) {
	exec := &flowExecution{}
	d := &Dispatcher{spec: serverapi.RunSpec{RuntimeType: "sandbox", CWD: "/root/workspace"}, execution: exec}
	output, code, timedOut, err := d.RunFlowCommand(context.Background(), "(ls\n)", map[string]string{"BLADE_STEP_a": "1"}, time.Minute)
	if err != nil || timedOut || code == nil || *code != 2 || output != "out\nwarn\n" {
		t.Fatalf("output=%q code=%v timedOut=%v err=%v", output, code, timedOut, err)
	}
	if exec.got.CWD != "/root/workspace" || exec.got.Env["BLADE_STEP_a"] != "1" || exec.got.Timeout != time.Minute || exec.got.Text != "(ls\n)" {
		t.Fatalf("command=%+v", exec.got)
	}
}

type lostExecution struct {
	backgroundExecution
	err error
}

func (e *lostExecution) Execute(context.Context, execution.Command, func([]byte)) (execution.CommandResult, error) {
	return execution.CommandResult{}, e.err
}

func TestRunFlowCommandUnknownOutcomeIsAnInterruption(t *testing.T) {
	for _, cause := range []error{execution.ErrDisconnected, execution.ErrStopUnconfirmed} {
		d := &Dispatcher{spec: serverapi.RunSpec{RuntimeType: "sandbox", CWD: "/root/workspace"}, execution: &lostExecution{err: cause}}
		if _, _, _, err := d.RunFlowCommand(context.Background(), "(ls\n)", nil, time.Minute); !errors.Is(err, loop.ErrFlowInterrupted) {
			t.Fatalf("%v -> %v", cause, err)
		}
	}
}
