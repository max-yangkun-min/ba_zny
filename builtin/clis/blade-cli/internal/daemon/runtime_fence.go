package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/daemonrpc"
)

// Runtime scope is platform lifecycle ownership, not a new user path permission.
// Unscoped operations on ordinary business paths keep their existing semantics.
type runtimeScope daemonrpc.RuntimeScope

type runtimeFenceParams struct {
	runtimeScope
	daemonrpc.RuntimeFenceParams
}

type runtimeRecord struct {
	Generation            int64  `json:"generation"`
	State                 string `json:"state"` // opening, open, closing, closed
	ProcessesMayBeRunning bool   `json:"processes_may_be_running,omitempty"`
}

type runtimeGate struct {
	mu               sync.Mutex
	record           runtimeRecord
	loadErr          error
	active           int
	processes        int
	recoveryRequired bool
	idle             chan struct{}
}

type runtimeError struct{ code, message string }

func (e *runtimeError) Error() string           { return e.message }
func runtimeFailure(code, message string) error { return &runtimeError{code, message} }

var runtimeSessionName = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,127}$`)

func (scope runtimeScope) present() bool {
	return scope.RuntimeSessionID != "" || scope.RuntimeGeneration != 0
}
func (scope runtimeScope) validate() error {
	if !runtimeSessionName.MatchString(scope.RuntimeSessionID) || scope.RuntimeGeneration <= 0 {
		return runtimeFailure("bad_runtime_scope", "runtime_session_id and positive runtime_generation are required")
	}
	return nil
}

func (s *Server) runtimeRoot(sessionID string) string {
	return filepath.Join(s.home, ".blade", "runtime", sessionID)
}
func (s *Server) runtimeRecordPath(sessionID string) string {
	return filepath.Join(s.home, ".blade", "runtime-lifecycle", sessionID+".json")
}

func (s *Server) runtimeGateFor(sessionID string) *runtimeGate {
	s.runtimeMu.Lock()
	defer s.runtimeMu.Unlock()
	if s.runtimeGates == nil {
		s.runtimeGates = make(map[string]*runtimeGate)
	}
	if gate := s.runtimeGates[sessionID]; gate != nil {
		return gate
	}
	gate := &runtimeGate{idle: make(chan struct{})}
	close(gate.idle)
	path := s.runtimeRecordPath(sessionID)
	info, err := os.Lstat(path)
	if err == nil {
		if !info.Mode().IsRegular() || info.Size() > 4096 {
			gate.loadErr = errors.New("invalid persisted runtime fence")
		} else if data, readErr := readRuntimeRecord(path); readErr != nil {
			gate.loadErr = readErr
		} else if json.Unmarshal(data, &gate.record) != nil || gate.record.Generation <= 0 || (gate.record.State != "open" && gate.record.State != "closed" && gate.record.State != "opening" && gate.record.State != "closing") {
			gate.loadErr = errors.New("invalid persisted runtime fence")
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		gate.loadErr = err
	}
	gate.recoveryRequired = gate.record.ProcessesMayBeRunning || gate.record.State == "opening" || gate.record.State == "closing"
	s.runtimeGates[sessionID] = gate
	return gate
}

// Persist outside the removable runtime subtree; timeouts never expire tombstones.
func (s *Server) persistRuntimeRecord(sessionID string, record runtimeRecord) error {
	path := s.runtimeRecordPath(sessionID)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	file, err := os.CreateTemp(filepath.Dir(path), ".fence-")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	if err = file.Chmod(0o600); err == nil {
		err = json.NewEncoder(file).Encode(record)
	}
	if err == nil {
		err = file.Sync()
	}
	closeErr := file.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return commitRuntimeRecord(file.Name(), path)
}

func (s *Server) acquireRuntime(scope runtimeScope) (func(), error) {
	if err := scope.validate(); err != nil {
		return nil, err
	}
	gate := s.runtimeGateFor(scope.RuntimeSessionID)
	gate.mu.Lock()
	defer gate.mu.Unlock()
	if gate.loadErr != nil {
		return nil, gate.loadErr
	}
	if gate.recoveryRequired {
		return nil, runtimeFailure("recovery_required", "runtime has unconfirmed work from an earlier daemon process")
	}
	if gate.record.Generation != scope.RuntimeGeneration {
		return nil, runtimeFailure("runtime_generation_stale", "runtime generation does not match")
	}
	if gate.record.State != "open" {
		return nil, runtimeFailure("runtime_closed", "session runtime is fenced")
	}
	if gate.active == 0 {
		gate.idle = make(chan struct{})
	}
	gate.active++
	return func() {
		gate.mu.Lock()
		defer gate.mu.Unlock()
		gate.active--
		if gate.active == 0 {
			close(gate.idle)
		}
	}, nil
}

func (s *Server) fenceRuntime(params runtimeFenceParams) (daemonrpc.RuntimeFenceResult, error) {
	s.stopMu.RLock()
	stopReadLocked := true
	defer func() {
		if stopReadLocked {
			s.stopMu.RUnlock()
		}
	}()
	if s.stopping {
		return daemonrpc.RuntimeFenceResult{}, runtimeFailure("runtime_stopping", "daemon is stopping")
	}

	if err := params.runtimeScope.validate(); err != nil {
		return daemonrpc.RuntimeFenceResult{}, err
	}
	if params.Action != "open" && params.Action != "close" && params.Action != "cleanup" {
		return daemonrpc.RuntimeFenceResult{}, runtimeFailure("bad_params", "unknown runtime fence action")
	}
	seconds := params.TimeoutSec
	if seconds == 0 {
		seconds = 30
	}
	if math.IsNaN(seconds) || math.IsInf(seconds, 0) || seconds <= 0 || seconds > 120 {
		return daemonrpc.RuntimeFenceResult{}, runtimeFailure("bad_params", "timeout_sec must be positive and at most 120")
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(seconds*float64(time.Second)))
	defer cancel()
	gate := s.runtimeGateFor(params.RuntimeSessionID)
	gate.mu.Lock()
	if gate.loadErr != nil {
		gate.mu.Unlock()
		return daemonrpc.RuntimeFenceResult{}, gate.loadErr
	}
	if gate.recoveryRequired {
		gate.mu.Unlock()
		return daemonrpc.RuntimeFenceResult{}, runtimeFailure("recovery_required", "runtime has unconfirmed work from an earlier daemon process")
	}
	old := gate.record
	if params.RuntimeGeneration < old.Generation {
		gate.mu.Unlock()
		return daemonrpc.RuntimeFenceResult{}, runtimeFailure("runtime_generation_stale", "runtime generation is stale")
	}
	result := func(state string) daemonrpc.RuntimeFenceResult {
		return daemonrpc.RuntimeFenceResult{RuntimeSessionID: params.RuntimeSessionID, RuntimeGeneration: params.RuntimeGeneration, State: state}
	}
	if params.Action == "cleanup" {
		defer gate.mu.Unlock()
		if params.RuntimeGeneration != old.Generation || old.State != "closed" {
			return daemonrpc.RuntimeFenceResult{}, runtimeFailure("runtime_closed_required", "cleanup requires the current closed generation")
		}
		if gate.active != 0 {
			return daemonrpc.RuntimeFenceResult{}, runtimeFailure("runtime_busy", "runtime operations have not drained")
		}
		if err := s.persistRuntimeRecord(params.RuntimeSessionID, old); err != nil {
			return daemonrpc.RuntimeFenceResult{}, err
		}
		if err := os.RemoveAll(s.runtimeRoot(params.RuntimeSessionID)); err != nil {
			return daemonrpc.RuntimeFenceResult{}, err
		}
		out := result("closed")
		out.Cleaned = true
		return out, nil
	}
	desired := "closing"
	if params.Action == "open" {
		desired = "opening"
	}
	if params.RuntimeGeneration == old.Generation {
		if (params.Action == "open" && old.State == "open") || (params.Action == "close" && old.State == "closed") {
			gate.mu.Unlock()
			return result(old.State), nil
		}
		if old.State != desired {
			gate.mu.Unlock()
			return daemonrpc.RuntimeFenceResult{}, runtimeFailure("runtime_generation_stale", "a closed or differently used generation cannot be reopened")
		}
	} else {
		// Publish the fence in memory before IO; on a persistence error stay closed.
		gate.record = runtimeRecord{Generation: params.RuntimeGeneration, State: desired, ProcessesMayBeRunning: gate.processes > 0}
	}
	if err := s.persistRuntimeRecord(params.RuntimeSessionID, gate.record); err != nil {
		gate.mu.Unlock()
		return daemonrpc.RuntimeFenceResult{}, err
	}
	idle := gate.idle
	gate.mu.Unlock()
	s.abortRuntimeFileWrites(params.RuntimeSessionID)
	s.stopMu.RUnlock()
	stopReadLocked = false
	executions := s.cancelOlderRuntimeExecutions(params.runtimeScope)
	if err := s.stopOlderNativeRuntime(ctx, params.runtimeScope); err != nil {
		return daemonrpc.RuntimeFenceResult{}, err
	}
	select {
	case <-idle:
	case <-ctx.Done():
		return daemonrpc.RuntimeFenceResult{}, runtimeFailure("runtime_busy", "runtime operations did not drain before the deadline")
	}
	if err := s.stopOlderNativeRuntime(ctx, params.runtimeScope); err != nil {
		return daemonrpc.RuntimeFenceResult{}, err
	}
	for _, execution := range executions {
		select {
		case <-execution.terminationDone:
		case <-ctx.Done():
			return daemonrpc.RuntimeFenceResult{}, runtimeFailure("runtime_busy", "execution termination did not finish")
		}
	}
	// A new transition may have overtaken the wait; never undo its newer fence.
	gate.mu.Lock()
	defer gate.mu.Unlock()
	if gate.record.Generation != params.RuntimeGeneration {
		return daemonrpc.RuntimeFenceResult{}, runtimeFailure("runtime_generation_stale", "runtime transition was superseded")
	}
	completed := "closed"
	if params.Action == "open" {
		completed = "open"
	}
	// A retry can reach this final check after an overlapping request already
	// persisted the same terminal transition. It is the same successful action,
	// not a newer fence that should trigger a host-side restore.
	if gate.record.State == completed {
		return result(completed), nil
	}
	if gate.record.State != desired {
		return daemonrpc.RuntimeFenceResult{}, runtimeFailure("runtime_generation_stale", "runtime transition was superseded")
	}
	if gate.processes != 0 {
		return daemonrpc.RuntimeFenceResult{}, runtimeFailure("runtime_busy", "runtime process ownership has not drained")
	}
	if params.Action == "open" {
		next := runtimeRecord{Generation: params.RuntimeGeneration, State: completed}
		if err := s.persistRuntimeRecord(params.RuntimeSessionID, next); err != nil {
			return daemonrpc.RuntimeFenceResult{}, err
		}
		gate.record = next
		return result(completed), nil
	}
	// A prepare admitted before close may have registered after the first sweep.
	s.cancelOlderRuntimeExecutions(params.runtimeScope)
	next := runtimeRecord{Generation: params.RuntimeGeneration, State: completed}
	if err := s.persistRuntimeRecord(params.RuntimeSessionID, next); err != nil {
		return daemonrpc.RuntimeFenceResult{}, err
	}
	gate.record = next
	return result(completed), nil
}

func (s *Server) cancelOlderRuntimeExecutions(scope runtimeScope) []*runningExecution {
	s.runningMu.Lock()
	for id, preparedScope := range s.preparedScopes {
		if preparedScope.RuntimeSessionID == scope.RuntimeSessionID && preparedScope.RuntimeGeneration < scope.RuntimeGeneration {
			delete(s.prepared, id)
			delete(s.preparedScopes, id)
		}
	}
	var running []*runningExecution
	for _, execution := range s.running {
		if execution.scope.RuntimeSessionID == scope.RuntimeSessionID && execution.scope.RuntimeGeneration < scope.RuntimeGeneration {
			running = append(running, execution)
		}
	}
	s.runningMu.Unlock()
	for _, execution := range running {
		go execution.terminate()
	}
	return running
}

// Resolve existing ancestors too, so a business-path symlink cannot bypass a
// platform runtime fence. This supplements, rather than replaces, RPC resolvers.
func canonicalRuntimePath(path string) (string, error) {
	absolute, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	var tail []string
	current := absolute
	links := 0
	for {
		resolved, err := filepath.EvalSymlinks(current)
		if err == nil {
			for i := len(tail) - 1; i >= 0; i-- {
				resolved = filepath.Join(resolved, tail[i])
			}
			return normalizeRuntimeCanonicalPath(resolved), nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return "", err
		}
		// A dangling link still names the mutation target. Resolve it before
		// appending missing components, just as for an existing file or parent.
		info, inspectErr := os.Lstat(current)
		if inspectErr != nil && !errors.Is(inspectErr, os.ErrNotExist) {
			return "", inspectErr
		}
		if inspectErr == nil && info.Mode()&os.ModeSymlink != 0 {
			links++
			if links > 255 {
				return "", errors.New("too many symlinks")
			}
			target, readErr := os.Readlink(current)
			if readErr != nil {
				return "", readErr
			}
			if !filepath.IsAbs(target) {
				parent, _ := filepath.Split(current)
				target = parent + target
			}
			current = target
			continue
		}
		// Split without cleaning: a link target such as dir-link/../SKILL.md
		// must resolve dir-link before interpreting its parent component.
		parent, name := filepath.Split(current)
		for len(parent) > len(filepath.VolumeName(parent))+1 && os.IsPathSeparator(parent[len(parent)-1]) {
			parent = parent[:len(parent)-1]
		}
		if parent == "" || parent == current {
			return "", err
		}
		tail = append(tail, name)
		current = parent
	}
}

func (s *Server) checkRuntimeMutationPath(raw, root string, scope runtimeScope, protectAncestors bool) (bool, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		raw = "."
	}
	path := raw
	if !filepath.IsAbs(path) {
		base := s.workspace
		if root != "" {
			base = s.resolveAgentPath(root)
		}
		path = filepath.Join(base, path)
	}
	path, err := canonicalRuntimePath(path)
	if err != nil {
		return false, err
	}
	runtimeBase, err := canonicalRuntimePath(s.runtimeRoot(""))
	if err != nil {
		return false, err
	}
	ledger, err := canonicalRuntimePath(filepath.Dir(s.runtimeRecordPath("unused")))
	if err != nil {
		return false, err
	}
	if under(path, ledger) || (protectAncestors && under(ledger, path)) {
		return true, runtimeFailure("runtime_scope_required", "lifecycle records and their ancestors cannot be mutated by file RPCs")
	}
	if path == runtimeBase || (protectAncestors && under(runtimeBase, path)) {
		return true, runtimeFailure("runtime_scope_required", "runtime root ancestors cannot be mutated by file RPCs")
	}
	if !under(path, runtimeBase) {
		return false, nil
	}
	relative, err := filepath.Rel(runtimeBase, path)
	if err != nil {
		return true, err
	}
	sessionID := strings.Split(relative, string(filepath.Separator))[0]
	if !scope.present() {
		return true, runtimeFailure("runtime_scope_required", "platform runtime writes require a session generation")
	}
	if sessionID != scope.RuntimeSessionID && !(runtime.GOOS == "windows" && strings.EqualFold(sessionID, scope.RuntimeSessionID)) {
		return true, runtimeFailure("runtime_scope_mismatch", "runtime path belongs to another session")
	}
	return true, nil
}

func (s *Server) admitRuntimeRequest(req request) (func(), error) {
	s.stopMu.RLock()
	defer s.stopMu.RUnlock()
	if s.stopping {
		return nil, runtimeFailure("runtime_stopping", "daemon is stopping")
	}
	var params struct {
		runtimeScope
		Path      string `json:"path"`
		Root      string `json:"root"`
		Source    string `json:"source"`
		Target    string `json:"target"`
		Cwd       string `json:"cwd"`
		SessionID string `json:"session_id"`
	}
	if len(req.Params) > 0 {
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return nil, runtimeFailure("bad_params", "invalid RPC params")
		}
	}
	if params.present() {
		if err := params.validate(); err != nil {
			return nil, err
		}
	}
	switch req.Method {
	case "native_chat", "native_session_init", "native_respond", "native_cancel":
		if !params.present() || params.SessionID != params.RuntimeSessionID {
			return nil, runtimeFailure("runtime_scope_required", "native RPC requires its matching session runtime scope")
		}
	}
	var paths []string
	switch req.Method {
	case "write_file", daemonrpc.MethodBeginFileWrite, "create_directory", "remove_directory", "remove_path", "transfer_pull", "transfer_push":
		paths = []string{params.Path}
	case "rename_path":
		paths = []string{params.Source, params.Target}
	case "copy_path", "copy_directory":
		paths = []string{params.Target}
	case daemonrpc.MethodExecuteCommand:
		paths = []string{params.Cwd}
	}
	effectiveRoot := params.Root
	switch req.Method {
	case "remove_directory", "copy_directory", "transfer_pull", "transfer_push", daemonrpc.MethodExecuteCommand:
		effectiveRoot = ""
	}
	managed := false
	for _, path := range paths {
		protectAncestors := req.Method == "remove_path" || req.Method == "remove_directory" || req.Method == "rename_path" || req.Method == "copy_path" || req.Method == "copy_directory"
		matched, err := s.checkRuntimeMutationPath(path, effectiveRoot, params.runtimeScope, protectAncestors)
		if err != nil {
			return nil, err
		}
		managed = managed || matched
	}
	if managed && (req.Method == "transfer_pull" || req.Method == "transfer_push") {
		return nil, runtimeFailure("runtime_transfer_unsupported", "platform runtime assets require bounded write_file, not asynchronous transfers")
	}
	if !params.present() {
		return func() {}, nil
	}
	return s.acquireRuntime(params.runtimeScope)
}

// Atomic create-only publication avoids clobbering user content between a
// path_info check and write_file. Hard-link publication never replaces a target.
func writeRuntimeFile(path string, source io.Reader, size int64, mode os.FileMode) (bool, error) {
	file, err := os.CreateTemp(filepath.Dir(path), ".blade-asset-")
	if err != nil {
		return false, err
	}
	defer os.Remove(file.Name())
	if err = file.Chmod(mode); err == nil {
		_, err = io.CopyN(file, source, size)
	}
	if err == nil {
		err = file.Sync()
	}
	closeErr := file.Close()
	if err != nil {
		return false, err
	}
	if closeErr != nil {
		return false, closeErr
	}
	if err = os.Link(file.Name(), path); errors.Is(err, os.ErrExist) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("publish runtime file: %w", err)
	}
	return true, nil
}

// writeRuntimeFileRoot is the confined create-only equivalent of writeRuntimeFile.
// O_EXCL is checked relative to the pinned root, so it cannot replace an existing
// file or follow a symlink outside that root.
func writeRuntimeFileRoot(root *os.Root, path string, source io.Reader, size int64, mode os.FileMode) (bool, error) {
	file, err := root.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
	if err != nil {
		if errors.Is(err, os.ErrExist) {
			return false, nil
		}
		return false, err
	}
	if err = file.Chmod(mode); err == nil {
		_, err = io.CopyN(file, source, size)
	}
	if err == nil {
		err = file.Sync()
	}
	closeErr := file.Close()
	if err != nil {
		return false, err
	}
	if closeErr != nil {
		return false, closeErr
	}
	return true, nil
}

func readRuntimeRecord(path string) ([]byte, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, 4097))
	if err != nil {
		return nil, err
	}
	if len(data) > 4096 {
		return nil, errors.New("runtime fence record exceeds limit")
	}
	return data, nil
}

func (s *Server) stopOlderNativeRuntime(ctx context.Context, scope runtimeScope) error {
	s.nativeMu.Lock()
	session := s.nativeSessions[scope.RuntimeSessionID]
	nativeScope := s.nativeScopes[scope.RuntimeSessionID]
	if session == nil || nativeScope.RuntimeGeneration >= scope.RuntimeGeneration {
		s.nativeMu.Unlock()
		return nil
	}
	s.nativeMu.Unlock()
	if err := session.CancelAndWait(ctx); err != nil {
		return runtimeFailure("runtime_busy", "native runtime did not stop before the deadline")
	}
	s.nativeMu.Lock()
	if s.nativeSessions[scope.RuntimeSessionID] == session {
		delete(s.nativeSessions, scope.RuntimeSessionID)
		delete(s.nativeScopes, scope.RuntimeSessionID)
	}
	s.nativeMu.Unlock()
	return nil
}

func (s *Server) startPreparedExecution(params executeCommandParams, cmd *exec.Cmd) (*runningExecution, error) {
	s.stopMu.RLock()
	defer s.stopMu.RUnlock()
	if s.stopping {
		return nil, runtimeFailure("runtime_stopping", "daemon is stopping")
	}
	var gate *runtimeGate
	if params.runtimeScope.present() {
		gate = s.runtimeGateFor(params.RuntimeSessionID)
		gate.mu.Lock()
		defer gate.mu.Unlock()
		if gate.loadErr != nil {
			return nil, gate.loadErr
		}
		if gate.record.Generation != params.RuntimeGeneration || gate.record.State != "open" {
			return nil, runtimeFailure("runtime_closed", "execution generation is fenced")
		}
	}
	s.runningMu.Lock()
	defer s.runningMu.Unlock()
	if _, ok := s.prepared[params.ExecutionID]; !ok {
		return nil, context.Canceled
	}
	if s.preparedScopes[params.ExecutionID] != params.runtimeScope {
		return nil, runtimeFailure("runtime_scope_mismatch", "execution scope does not match its preparation")
	}
	delete(s.prepared, params.ExecutionID)
	delete(s.preparedScopes, params.ExecutionID)
	if _, exists := s.running[params.ExecutionID]; exists {
		return nil, fmt.Errorf("execution_id %q is already running", params.ExecutionID)
	}
	process, err := s.startRuntimeProcessLocked(params.runtimeScope, gate, cmd)
	if err != nil {
		return nil, err
	}
	process.scope = params.runtimeScope
	if s.running == nil {
		s.running = make(map[string]*runningExecution)
	}
	s.running[params.ExecutionID] = process
	return process, nil
}

func (s *Server) startRuntimeProcessLocked(scope runtimeScope, gate *runtimeGate, cmd *exec.Cmd) (*runningExecution, error) {
	if gate != nil {
		if gate.recoveryRequired {
			return nil, runtimeFailure("recovery_required", "runtime has unconfirmed work from an earlier daemon process")
		}
		gate.record.ProcessesMayBeRunning = true
		if err := s.persistRuntimeRecord(scope.RuntimeSessionID, gate.record); err != nil {
			return nil, err
		}
		gate.processes++
	}
	process, err := startTrackedProcess(cmd)
	if err != nil {
		if gate != nil {
			s.releaseRuntimeProcessLocked(scope.RuntimeSessionID, gate)
		}
		return nil, err
	}
	if gate != nil {
		process.onExited = func() {
			gate.mu.Lock()
			defer gate.mu.Unlock()
			s.releaseRuntimeProcessLocked(scope.RuntimeSessionID, gate)
		}
	}
	return process, nil
}

func (s *Server) releaseRuntimeProcessLocked(sessionID string, gate *runtimeGate) {
	gate.processes--
	gate.record.ProcessesMayBeRunning = gate.processes != 0
	if err := s.persistRuntimeRecord(sessionID, gate.record); err != nil {
		// The old durable true marker deliberately causes recovery_required on restart.
		fmt.Fprintf(os.Stderr, "warning: persist runtime process completion: %v\n", err)
	}
}

func (s *Server) startNativeScopedProcess(scope runtimeScope, cmd *exec.Cmd) (*runningExecution, error) {
	s.stopMu.RLock()
	defer s.stopMu.RUnlock()
	if s.stopping {
		return nil, runtimeFailure("runtime_stopping", "daemon is stopping")
	}
	if !scope.present() {
		return startTrackedProcess(cmd)
	}
	gate := s.runtimeGateFor(scope.RuntimeSessionID)
	gate.mu.Lock()
	defer gate.mu.Unlock()
	if gate.loadErr != nil {
		return nil, gate.loadErr
	}
	if gate.record.Generation != scope.RuntimeGeneration || gate.record.State != "open" {
		return nil, runtimeFailure("runtime_closed", "native runtime generation is fenced")
	}
	return s.startRuntimeProcessLocked(scope, gate, cmd)
}
