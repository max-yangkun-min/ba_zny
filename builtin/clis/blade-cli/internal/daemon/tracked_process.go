package daemon

import (
	"context"
	"fmt"
	"os/exec"
)

// Track command process groups and their terminal boundaries.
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

func (s *Server) startPreparedExecution(params executeCommandParams, cmd *exec.Cmd) (*runningExecution, error) {
	s.stopMu.RLock()
	defer s.stopMu.RUnlock()
	if s.stopping {
		return nil, rpcFailure("daemon_stopping", "daemon is stopping")
	}
	s.runningMu.Lock()
	defer s.runningMu.Unlock()
	if _, ok := s.prepared[params.ExecutionID]; !ok {
		return nil, context.Canceled
	}
	delete(s.prepared, params.ExecutionID)
	if _, exists := s.running[params.ExecutionID]; exists {
		return nil, fmt.Errorf("execution_id %q is already running", params.ExecutionID)
	}
	process, err := startTrackedProcess(cmd)
	if err != nil {
		return nil, err
	}
	if s.running == nil {
		s.running = make(map[string]*runningExecution)
	}
	s.running[params.ExecutionID] = process
	return process, nil
}
