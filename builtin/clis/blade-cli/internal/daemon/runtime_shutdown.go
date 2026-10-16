package daemon

import (
	"context"
	"fmt"
	"os"
	"time"
)

func (s *Server) runtimeIsStopping() bool {
	s.stopMu.RLock()
	defer s.stopMu.RUnlock()
	return s.stopping
}

func (s *Server) shutdownRuntimes() {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := s.shutdownRuntimeProcesses(ctx); err != nil {
		fmt.Fprintf(os.Stderr, "runtime shutdown remains unconfirmed: %v\n", err)
	}
}

func (s *Server) shutdownRuntimeProcesses(ctx context.Context) error {
	s.shutdownMu.Lock()
	defer s.shutdownMu.Unlock()
	s.stopMu.Lock()
	if s.quiesced {
		s.stopMu.Unlock()
		return nil
	}
	s.stopping = true
	s.stopMu.Unlock()
	s.stopPendingFileWrites()
	s.runningMu.Lock()
	s.prepared = nil
	var executions []*runningExecution
	for _, execution := range s.running {
		executions = append(executions, execution)
	}
	s.runningMu.Unlock()
	for _, execution := range executions {
		go execution.terminate()
	}
	if err := s.shutdownFileWrites(ctx); err != nil {
		return err
	}
	for _, execution := range executions {
		select {
		case <-execution.terminationDone:
		case <-ctx.Done():
			return ctx.Err()
		}
		select {
		case <-execution.done:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	s.stopMu.Lock()
	s.quiesced = true
	s.stopMu.Unlock()
	return nil
}

func (s *Server) resumeAfterConfirmedRollback() {
	s.shutdownMu.Lock()
	s.stopMu.Lock()
	s.quiesced = false
	s.stopping = false
	s.stopMu.Unlock()
	s.fileWriteMu.Lock()
	s.fileWriteStopped = false
	s.fileWriteMu.Unlock()
	s.shutdownMu.Unlock()
	if s.reconnectAfterRollback != nil {
		s.reconnectAfterRollback()
	}
}

func (s *Server) checkAccepting() error {
	if s.runtimeIsStopping() {
		return rpcFailure("daemon_stopping", "daemon is stopping")
	}
	return nil
}

type rpcError struct{ code, message string }

func (e *rpcError) Error() string           { return e.message }
func rpcFailure(code, message string) error { return &rpcError{code, message} }
