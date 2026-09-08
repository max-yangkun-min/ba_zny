package daemon

import (
	"context"
	"fmt"
	"os/exec"
)

// Native providers keep their existing protocols but share process-group
// ownership and an observable terminal boundary with ordinary daemon commands.
func startTrackedProcess(cmd *exec.Cmd) (*runningExecution, error) {
	configureCommandProcessGroup(cmd)
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	group := retainCommandProcessGroup(cmd)
	if err := resumeCommandProcess(cmd); err != nil {
		_ = signalCommandProcessGroup(cmd, group, true)
		_, _ = cmd.Process.Wait()
		closeCommandProcessGroup(group)
		return nil, fmt.Errorf("resume command process: %w", err)
	}
	return &runningExecution{cmd: cmd, done: make(chan struct{}), terminationDone: make(chan struct{}), processGroup: group}, nil
}

func finishNativeProcess(process *runningExecution) {
	_ = process.cmd.Wait()
	if process.onExited != nil {
		process.onExited()
	}
	close(process.done)
	process.closeProcessGroup()
}

func stopNativeProcess(ctx context.Context, process *runningExecution) error {
	if process == nil {
		return nil
	}
	select {
	case <-process.done:
		return nil
	default:
	}
	go process.terminate()
	select {
	case <-process.terminationDone:
	case <-ctx.Done():
		return ctx.Err()
	}
	select {
	case <-process.done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

type nativeProcessStarter func(*exec.Cmd) (*runningExecution, error)
