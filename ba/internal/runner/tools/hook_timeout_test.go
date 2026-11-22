package tools

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
)

type timedOutHookExecution struct {
	execution.Environment
	err error
}

func (e timedOutHookExecution) Execute(context.Context, execution.Command, func([]byte)) (execution.CommandResult, error) {
	return execution.CommandResult{TimedOut: true}, e.err
}

func TestExecuteHookChecksTimeoutBeforeMissingExitCode(t *testing.T) {
	for _, upstreamErr := range []error{nil, errors.New("execution ended")} {
		dispatcher := Dispatcher{execution: timedOutHookExecution{err: upstreamErr}}
		if _, _, err := dispatcher.ExecuteHook(t.Context(), "guard", "{}", time.Second); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("BSS timeout looked like successful execution: %v", err)
		}
	}
}
