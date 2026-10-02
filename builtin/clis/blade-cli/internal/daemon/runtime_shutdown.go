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

// Quiesce the existing receiver before process exit or handover. A transport
// reconnect does not call this: it keeps the same ownership and running work.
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
	s.preparedScopes = nil
	var executions []*runningExecution
	for _, execution := range s.running {
		executions = append(executions, execution)
	}
	s.runningMu.Unlock()
	for _, execution := range executions {
		go execution.terminate()
	}
	if err := s.stopAllNativeRuntimes(ctx); err != nil {
		return err
	}
	// Request process cancellation before waiting on a taken local file commit;
	// blocked filesystem IO must not consume the deadline before those signals.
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
	s.runtimeMu.Lock()
	gates := make(map[string]*runtimeGate, len(s.runtimeGates))
	for id, gate := range s.runtimeGates {
		gates[id] = gate
	}
	s.runtimeMu.Unlock()
	for _, gate := range gates {
		gate.mu.Lock()
		idle := gate.idle
		gate.mu.Unlock()
		select {
		case <-idle:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	// A provider initialization admitted before stopping may publish after sweep one.
	if err := s.stopAllNativeRuntimes(ctx); err != nil {
		return err
	}
	for id, gate := range gates {
		gate.mu.Lock()
		if gate.loadErr != nil || gate.recoveryRequired {
			gate.mu.Unlock()
			continue
		}
		if gate.processes != 0 || gate.active != 0 {
			gate.mu.Unlock()
			return runtimeFailure("runtime_busy", "runtime ownership did not drain at shutdown")
		}
		next := gate.record
		if next.State == "opening" {
			next.State = "open"
		}
		if next.State == "closing" {
			next.State = "closed"
		}
		next.ProcessesMayBeRunning = false
		if next.Generation > 0 {
			if err := s.persistRuntimeRecord(id, next); err != nil {
				gate.mu.Unlock()
				return err
			}
			gate.record = next
		}
		gate.mu.Unlock()
	}
	s.stopMu.Lock()
	s.quiesced = true
	s.stopMu.Unlock()
	return nil
}

func (s *Server) stopAllNativeRuntimes(ctx context.Context) error {
	s.nativeMu.Lock()
	sessions := make(map[string]nativeSession, len(s.nativeSessions))
	for id, session := range s.nativeSessions {
		sessions[id] = session
	}
	s.nativeMu.Unlock()
	for id, session := range sessions {
		if err := session.CancelAndWait(ctx); err != nil {
			return err
		}
		s.nativeMu.Lock()
		if s.nativeSessions[id] == session {
			delete(s.nativeSessions, id)
			delete(s.nativeScopes, id)
		}
		s.nativeMu.Unlock()
	}
	return nil
}

// Only a handover that has confirmed the successor is gone may resume. Reload
// durable generations because that successor may have handled work before exit.
func (s *Server) resumeAfterConfirmedRollback() {
	s.shutdownMu.Lock()
	s.stopMu.RLock()
	reload := s.quiesced
	s.stopMu.RUnlock()
	if reload {
		s.runtimeMu.Lock()
		s.runtimeGates = nil
		s.runtimeMu.Unlock()
	}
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
