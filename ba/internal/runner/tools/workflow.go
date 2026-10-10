package tools

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
)

// RunFlowCommand runs one command step of a skill's fixed flow in the
// session workspace. Output is stdout and stderr in arrival order, capped.
func (d *Dispatcher) RunFlowCommand(ctx context.Context, text string, env map[string]string, timeout time.Duration) (string, *int, bool, error) {
	var out strings.Builder
	result, err := d.execution.Execute(ctx, execution.Command{Text: text, CWD: d.cwd(), Env: env, Timeout: timeout},
		func(chunk []byte) {
			// The step value is cut to 64KiB later; the execution channel already
			// keeps at most 100KiB, so this only guards a misbehaving stream.
			if out.Len() < 128*1024 {
				out.Write(chunk)
			}
		})
	if errors.Is(err, execution.ErrDisconnected) || errors.Is(err, execution.ErrStopUnconfirmed) {
		// Outcome unknown, the command may still run: stop the run like Bash does.
		return out.String(), nil, false, loop.ErrFlowInterrupted
	}
	if err != nil {
		return out.String(), nil, false, err
	}
	output := out.String()
	if output == "" {
		output = result.Output
	}
	return output, result.ExitCode, result.TimedOut, nil
}
