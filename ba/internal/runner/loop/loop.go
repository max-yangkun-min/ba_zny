// Package loop owns one ordinary chat run at a time under the P4 session lock.
package loop

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/url"
	"reflect"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/compaction"
	contextprojection "github.com/blade-hq/blade-agent/ba/internal/runner/context"
	"github.com/blade-hq/blade-agent/ba/internal/runner/hooks"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/observability"
	"github.com/blade-hq/blade-agent/ba/internal/runner/plan"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
)

type Server interface {
	SnapshotSkillFiles(context.Context, serverapi.Lookup, *string) error
	GetRunSpec(context.Context, serverapi.Lookup) (serverapi.RunSpec, error)
	GetExecutionBinding(context.Context, serverapi.Lookup) (serverapi.ExecutionBinding, error)
	GetCredential(context.Context, serverapi.Lookup) (serverapi.Credential, error)
	ResolveToolEnv(context.Context, serverapi.Lookup) (map[string]string, error)
	RenderSystemSections(context.Context, serverapi.Lookup, serverapi.RunSpec) (string, error)
	LoadContextAtoms(context.Context, serverapi.Lookup) ([]serverapi.Atom, error)
	CommitWorkspaceChange(context.Context, serverapi.Lookup, string) error
	GetHookConfigs(context.Context, serverapi.Lookup) ([]json.RawMessage, error)
}

type Model interface {
	Complete(context.Context, llm.Request, func(llm.DeltaEvent)) (llm.Message, error)
}

type ToolResult struct {
	Output        string
	IsError       bool
	Metadata      map[string]any
	ExtraContent  []any
	Truncated     bool
	AppendRecords []sessions.Entry
	Interrupted   bool
	Pause         map[string]any
	Terminal      map[string]any
}

type Tool interface {
	Call(context.Context, string, string, string, map[string]any) ToolResult
	Close() error
}

type ToolFactory func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error)

type cwdStateKey struct{}

type CWDState struct {
	mu            sync.RWMutex
	value         string
	workspaceRoot string
}

func NewCWDState(cwd, workspaceRoot string) *CWDState {
	if workspaceRoot == "" {
		workspaceRoot = cwd
	}
	return &CWDState{value: cwd, workspaceRoot: workspaceRoot}
}

func (s *CWDState) Get() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.value
}

func (s *CWDState) Set(value string) {
	s.mu.Lock()
	s.value = value
	s.mu.Unlock()
}

// Paths snapshots both values together. An ordinary cwd refresh never widens
// the workspace boundary; only a confirmed permanent CD can select a new root.
func (s *CWDState) Paths() (cwd, workspaceRoot string) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.value, s.workspaceRoot
}

func (s *CWDState) CommitWorkspace(value string) {
	s.mu.Lock()
	s.value, s.workspaceRoot = value, value
	s.mu.Unlock()
}

func CWDStateFromContext(ctx context.Context) *CWDState {
	state, _ := ctx.Value(cwdStateKey{}).(*CWDState)
	return state
}

type planLockKey struct{}

// PlanMutexFromContext is shared by every dispatcher opened for one run.
func PlanMutexFromContext(ctx context.Context) *sync.Mutex {
	mu, _ := ctx.Value(planLockKey{}).(*sync.Mutex)
	return mu
}

type hookConfigKey struct{}

func pausedOutcome(pause map[string]any) sessions.RunOutcome {
	data, _ := json.Marshal(pause)
	return sessions.RunOutcome{Status: "waiting_for_input", FinishReason: "ask_user", PauseToolData: data}
}

func callTool(ctx context.Context, tool Tool, hookRunner *hooks.Runner, sessionID, loopName, name, callID string, args map[string]any) (ToolResult, map[string]any) {
	return callWithHooks(ctx, hookRunner, sessionID, name, args, func(args map[string]any) ToolResult {
		return tool.Call(ctx, loopName, name, callID, args)
	})
}

func callWithHooks(ctx context.Context, hookRunner *hooks.Runner, sessionID, name string, args map[string]any, run func(map[string]any) ToolResult) (ToolResult, map[string]any) {
	before := hookRunner.Run(ctx, hooks.Event{Name: "PreToolUse", SessionID: sessionID, ToolName: name, ToolInput: args})
	if before.ToolInput != nil {
		args = before.ToolInput
	}
	var result ToolResult
	if before.Decision == "deny" {
		return ToolResult{Output: before.Reason, IsError: true}, args
	}
	result = run(args)
	if ctx.Err() != nil && !result.Interrupted {
		return ToolResult{Output: "已停止", IsError: true}, args
	}
	if ctx.Err() == nil {
		after := hookRunner.Run(ctx, hooks.Event{Name: "PostToolUse", SessionID: sessionID, ToolName: name, ToolInput: args, ToolResult: result.Output})
		if after.Decision == "deny" {
			// Keep Interrupted: an unknown execution outcome must still stop the run.
			result = ToolResult{Output: after.Reason, IsError: true, Interrupted: result.Interrupted}
		} else if after.ToolResult != nil {
			result.Output = *after.ToolResult
		}
	}
	return result, args
}

var errWorkspaceCommit = errors.New("workspace change confirmation failed")

// commitToolRecords is the acceptance boundary for tool effects. A denied
// post-hook result has no records, and in-memory state is applied only after
// the durable records and workspace confirmation succeed.
func commitToolRecords(ctx context.Context, handle *runner.RunHandle, tool Tool, server Server,
	lookup serverapi.Lookup, loopName, branchTip string, result *ToolResult) (string, error) {
	committedWorkspace := false
	for _, record := range result.AppendRecords {
		if record.ID == "" {
			record.ID = newID("record")
		}
		detached := sessions.IsDetachedAnnotation(record.Kind)
		if record.ParentID == "" && !detached {
			record.ParentID = branchTip
		}
		if record.LoopName == "" {
			record.LoopName = loopName
		}
		if record.Kind == "workspace_change" {
			if record.Extra == nil {
				record.Extra = make(map[string]json.RawMessage)
			}
			// This is the server's durable input to the commit request. Only
			// the later successful tool result may announce a selected workspace.
			record.Extra["requires_confirmation"] = json.RawMessage(`true`)
		}
		written, err := handle.Append(ctx, record)
		if err != nil {
			return branchTip, err
		}
		if !detached {
			branchTip = written.ID
		}
		if written.Kind == "workspace_change" {
			if err := server.CommitWorkspaceChange(ctx, lookup, written.ID); err != nil {
				return branchTip, fmt.Errorf("%w: %v", errWorkspaceCommit, err)
			}
			var change map[string]any
			if err := json.Unmarshal(written.Extra["data"], &change); err != nil {
				return branchTip, fmt.Errorf("%w: invalid workspace record", errWorkspaceCommit)
			}
			if result.Metadata == nil {
				result.Metadata = make(map[string]any)
			}
			result.Metadata["workspace_changed"] = true
			result.Metadata["workspace_change"] = change
			result.Metadata["workspace_change_entry_id"] = written.ID
			committedWorkspace = true
		}
	}
	if applier, ok := tool.(interface{ ApplyCommitted(ToolResult) }); ok && committedWorkspace {
		applier.ApplyCommitted(*result)
	}
	return branchTip, nil
}

type Engine struct {
	Redis      runner.Redis
	Server     Server
	Model      Model
	NewTools   ToolFactory
	Workspace  string
	RunnerID   string
	UserLimit  int
	Logger     *slog.Logger
	Tracing    *observability.Tracing
	ServiceKey []byte
	draining   atomic.Bool
}

// PreclaimError leaves the Redis delivery pending without taking ownership.
// The same consumer may retry once its server or capacity is available.
type PreclaimError struct{ Err error }

var errDraining = errors.New("runner is draining")

type PermanentError struct{ Err error }

func (e *PermanentError) Error() string { return e.Err.Error() }
func (e *PermanentError) Unwrap() error { return e.Err }

func (e *PreclaimError) Error() string { return e.Err.Error() }
func (e *PreclaimError) Unwrap() error { return e.Err }

func (e *Engine) Run(ctx context.Context, claim runner.PendingRun) (runErr error) {
	runStatus := "interrupted"
	ctx, finishTrace := e.Tracing.Start(ctx, "chat.start", "chat.end", claim.Request.SessionID, claim.Request.RunID, nil)
	defer func() { finishTrace(map[string]any{"status": runStatus}) }()
	lookup := serverapi.Lookup{SessionID: claim.Request.SessionID, UserID: claim.Request.UserID, Resume: claim.Request.Kind == "resume"}
	var secrets serviceauth.RuntimeSecrets
	if claim.Request.RuntimeEnv != "" {
		var err error
		secrets, err = serviceauth.DecryptRuntimeSecrets(e.ServiceKey, lookup.SessionID, claim.Request.RunID, claim.Request.RuntimeEnv)
		if err != nil {
			return &PermanentError{Err: err}
		}
	}
	lookup.RegistryToken = secrets.RegistryToken
	ctx = serverapi.WithRegistryToken(ctx, lookup.SessionID, secrets.RegistryToken)
	if secrets.RuntimeEnv == nil {
		secrets.RuntimeEnv = map[string]string{}
	}
	runtimeEnv := secrets.RuntimeEnv
	if claim.Request.Input != nil {
		encoded, err := json.Marshal(claim.Request.Input)
		if err != nil {
			return &PermanentError{Err: err}
		}
		lookup.Input = encoded
	}
	var checkpointsEnabled bool
	snapshotFiles := func(tip string) {
		if !checkpointsEnabled {
			return
		}
		var key *string
		if tip != "" {
			key = &tip
		}
		// A cancelled model/tool must still capture its final files. Do not
		// detach a timed-out copy while releasing the owning history lock.
		if err := e.Server.SnapshotSkillFiles(context.WithoutCancel(ctx), lookup, key); err != nil && e.Logger != nil {
			e.Logger.Warn("skill file snapshot failed", "session_id", lookup.SessionID, "error_type", fmt.Sprintf("%T", err))
		}
	}
	snapshotCurrent := func(owned *runner.RunHandle) {
		if !checkpointsEnabled || owned == nil {
			return
		}
		entries, err := owned.Entries()
		if err == nil {
			snapshotFiles(sessions.HistoryFromEntries(entries).ActiveBranch)
		}
	}
	stopRenew := func() {}
	var observedStop *runner.PendingCommand // Read only after stopRenew joins WatchStop.
	runCancelled := func() bool { return ctx.Err() != nil }
	afterSnapshotOutcome := func(outcome sessions.RunOutcome) sessions.RunOutcome {
		if runCancelled() && !outcome.CompactionRun {
			outcome.Status, outcome.FinishReason = "interrupted", "user_stop"
			outcome.StructuredResult, outcome.PauseToolData = nil, nil
		}
		return outcome
	}
	endOwned := func(endCtx context.Context, owned *runner.RunHandle, outcome sessions.RunOutcome) error {
		snapshotCurrent(owned)
		if state := CWDStateFromContext(ctx); state != nil {
			cwd := state.Get()
			outcome.WorkspaceCWD = &cwd
		}
		stopRenew()
		outcome = afterSnapshotOutcome(outcome)
		var stopErr error
		if observedStop != nil {
			stopErr = owned.RecordObservedStop(endCtx, *observedStop)
		}
		err := owned.EndWithOutcome(endCtx, outcome)
		if err == nil {
			runStatus = outcome.Status
		}
		return errors.Join(stopErr, err)
	}
	var handle *runner.RunHandle
	var headless bool
	var outputSchema json.RawMessage
	started := false
	defer func() {
		defer func() { stopRenew() }()
		if recovered := recover(); recovered != nil {
			runErr = fmt.Errorf("run panic: %v", recovered)
		}
		if runErr != nil && handle != nil && !started {
			_ = handle.Close(context.Background())
			handle = nil
		}
		if runErr != nil && handle != nil {
			// The error belongs to this session. Keep the process and other runs alive.
			endCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			outcome := sessions.RunOutcome{Status: runStatus, FinishReason: "runner_error", Error: llm.SafeProviderErrorMessage(runErr)}
			// A manual compaction run must not change the session's business status.
			outcome.CompactionRun = claim.Request.Input != nil && claim.Request.Input.StartReason == "manual-compaction"
			if headless {
				outcome.Status = "failed"
				outcome.StructuredResult = headlessExceptionResult(runErr, outputSchema)
				runStatus = "failed"
			}
			if endErr := endOwned(endCtx, handle, outcome); endErr != nil {
				runErr = errors.Join(runErr, endErr)
			}
		}
		var pending *PreclaimError
		if runErr != nil && !started && !errors.As(runErr, &pending) {
			if !retryablePreclaim(runErr) {
				runErr = &PermanentError{Err: runErr}
			} else {
				runErr = &PreclaimError{Err: runErr}
			}
		}
	}()
	if e.Server == nil || e.Model == nil || e.NewTools == nil {
		return errors.New("runner dependencies are incomplete")
	}
	var spec serverapi.RunSpec
	var err error
	resuming := claim.Request.Kind == "resume"
	if resuming {
		frozen, boundary, readErr := runner.ReadResume(e.Workspace, claim)
		if readErr != nil {
			return readErr
		}
		if boundary == nil || claim.Reclaimed {
			// Duplicates and lost claimants still use the locked P4 decision table.
			_, err = e.Redis.StartClaim(ctx, e.Workspace, e.RunnerID, e.UserLimit, claim, nil)
			return err
		}
		if err = json.Unmarshal(frozen, &spec); err != nil {
			return err
		}
		spec.Raw = frozen
		spec.BranchTip = boundary.BranchTip
		if spec.WorkspaceRoot == "" {
			spec.WorkspaceRoot = spec.CWD
		}
		if boundary.CWD != "" {
			spec.CWD = boundary.CWD
		}
		if boundary.WorkspaceRoot != "" {
			spec.WorkspaceRoot = boundary.WorkspaceRoot
		}
		// Keep all input options from this run, including channel identity and
		// continuation reason. The original message is already in history.
		var input runner.ChatInput
		if err = json.Unmarshal(frozen, &input); err != nil {
			return err
		}
		input.Message, input.DisplayMessage = nil, nil
		input.ModelOverride, input.BranchTip = spec.Model, spec.BranchTip
		lookup.Input, err = json.Marshal(input)
		if err != nil {
			return err
		}
		ctx = serverapi.WithMCPToolSnapshot(ctx, lookup.SessionID, spec.MCPToolSnapshot)
		fresh, err := e.Server.GetRunSpec(ctx, lookup)
		if err != nil {
			return err
		}
		if fresh.SessionID != spec.SessionID || fresh.UserID != spec.UserID || fresh.RuntimeType != spec.RuntimeType {
			return errors.New("mismatched runtime binding")
		}
		spec.BgHostRoot, spec.BgContainerRoot = fresh.BgHostRoot, fresh.BgContainerRoot
		spec.SandboxAddress, spec.ContainerID, spec.DaemonID = fresh.SandboxAddress, fresh.ContainerID, fresh.DaemonID
	} else {
		spec, err = e.Server.GetRunSpec(ctx, lookup)
		if err != nil {
			return err
		}
	}
	if spec.SessionID != lookup.SessionID || spec.UserID != lookup.UserID || len(spec.Raw) == 0 {
		return errors.New("server returned a mismatched or empty run spec")
	}
	ctx = serverapi.WithMCPToolSnapshot(ctx, lookup.SessionID, spec.MCPToolSnapshot)
	// GetRunSpec has authorized and frozen this message's asset selection.
	// Every later Context load, including post-compaction rehydration, must
	// use that snapshot instead of resolving the original references again.
	// Keep claim.Request.Input unchanged: it owns display/new-message scope.
	frozenInput := runner.ChatInput{}
	if len(lookup.Input) > 0 {
		if err := json.Unmarshal(lookup.Input, &frozenInput); err != nil {
			return err
		}
	}
	frozenInput.TopicAssetRefs = spec.TopicAssetRefs
	frozenInput.TopicAssetNote = spec.TopicAssetNote
	lookup.Input, err = json.Marshal(frozenInput)
	if err != nil {
		return err
	}
	checkpointsEnabled = spec.FileCheckpointsEnabled && (claim.Request.Input == nil || claim.Request.Input.StartReason != "manual-compaction")
	headless, outputSchema = spec.Headless, spec.OutputSchema
	credentials, err := e.Server.GetCredential(ctx, lookup)
	if err != nil {
		return err
	}
	envLookup := lookup
	envLookup.RuntimeEnv = runtimeEnv
	env, err := e.Server.ResolveToolEnv(ctx, envLookup)
	if err != nil {
		return err
	}
	// Context queries need the keys of this run, not another worker's environment cache.
	keys := make([]string, 0, len(env))
	for key := range env {
		keys = append(keys, key)
	}
	slices.Sort(keys)
	lookup.EnvironmentKeys = &keys
	// Prepare execution before ownership: a temporary outage must leave the
	// delivery pending, with no run_end or acknowledgement.
	ctx = context.WithValue(ctx, planLockKey{}, new(sync.Mutex))
	ctx = context.WithValue(ctx, cwdStateKey{}, NewCWDState(spec.CWD, spec.WorkspaceRoot))
	var tool Tool
	needsTools := resuming || claim.Request.Input == nil || claim.Request.Input.StartReason != "manual-compaction"
	defer func() {
		if tool != nil {
			_ = tool.Close()
		}
	}()
	// Only ciphertext is transported; runtimeEnv and refreshed credentials stay in memory.
	handle, err = e.Redis.StartClaim(ctx, e.Workspace, e.RunnerID, e.UserLimit, claim, spec.Raw, func(prepareCtx context.Context, lockedEntries []sessions.Entry) error {
		if claim.Request.Input != nil && claim.Request.Input.BranchTip != "" && !slices.ContainsFunc(lockedEntries, func(entry sessions.Entry) bool { return entry.ID == claim.Request.Input.BranchTip }) {
			// Preserve R2's visible invalid-branch run_start/run_end pair, but
			// do not prepare execution for a tip already removed by Drain.
			if e.draining.Load() {
				return errDraining
			}
			return nil
		}
		fresh, bindingErr := e.Server.GetExecutionBinding(prepareCtx, lookup)
		if bindingErr != nil {
			return bindingErr
		}
		if fresh.RuntimeType != spec.RuntimeType {
			return errors.New("mismatched runtime binding")
		}
		// Tool environment was prepared for this exact sandbox before claim.
		// A replacement needs a new preparation attempt before opening tools.
		if spec.RuntimeType == "sandbox" && fresh.ContainerID != spec.ContainerID {
			return &PreclaimError{Err: errors.New("prepared sandbox binding changed")}
		}
		spec.SandboxAddress, spec.ContainerID, spec.DaemonID = fresh.SandboxAddress, fresh.ContainerID, fresh.DaemonID
		if needsTools {
			var openErr error
			tool, openErr = e.NewTools(prepareCtx, spec, credentials, env)
			if openErr != nil {
				return &PreclaimError{Err: openErr}
			}
		}
		if e.draining.Load() {
			return errDraining
		}
		if !resuming && claim.Request.NotificationID != "" {
			snapshotFiles(sessions.HistoryFromEntries(lockedEntries).ActiveBranch)
		}
		return nil
	})
	if err != nil || handle == nil {
		return err
	}
	started = true
	prepareInput := func(inputCtx context.Context, content any) (any, error) {
		var read func(context.Context, string) ([]byte, error)
		if reader, ok := tool.(interface {
			ReadInputAttachment(context.Context, string) ([]byte, error)
		}); ok {
			read = reader.ReadInputAttachment
		}
		return sessions.PrepareInputAttachments(inputCtx, e.Workspace, lookup.SessionID, content, read)
	}
	handle.PrepareInput = prepareInput
	history, err := sessions.ReadRootHistoryAt(e.Workspace, lookup.SessionID)
	if err != nil {
		return err
	}
	explicitTip := claim.Request.Input != nil && claim.Request.Input.BranchTip != ""
	if claim.Request.NotificationID != "" || (!resuming && !explicitTip) {
		// GetRunSpec froze the tip before StartClaim drained queued writes or
		// appended a background completion. Without an explicit tip from the
		// caller, the freshly read log tip is the active branch for every path.
		spec.BranchTip = history.ActiveBranch
	}
	// Selection and validity are separate: a caller may select an existing
	// inactive branch, but no path may append to a tip removed by the drain.
	if spec.BranchTip != "" && !slices.ContainsFunc(history.Entries, func(entry sessions.Entry) bool {
		return entry.ID == spec.BranchTip
	}) {
		return fmt.Errorf("run branch tip %q no longer exists", spec.BranchTip)
	}
	if !resuming {
		if err := applyStartTransition(ctx, handle, e.Server, &lookup, &spec); err != nil {
			return err
		}
		history, err = sessions.ReadRootHistoryAt(e.Workspace, lookup.SessionID)
		if err != nil {
			return err
		}
		if claim.Request.NotificationID == "" && claim.Request.Input != nil && len(claim.Request.Input.Message) > 0 && string(claim.Request.Input.Message) != "null" {
			snapshotFiles(spec.BranchTip)
		}
	}
	identity := llm.CallIdentity{SessionID: lookup.SessionID, UserID: lookup.UserID,
		RunID: claim.Request.RunID, LoopName: "root", CallRole: "main", Source: "ui"}
	if spec.Headless {
		identity.Source = "sdk"
	}
	ctx = llm.WithCallIdentity(ctx, identity)
	workCtx, cancelWork := context.WithCancel(ctx)
	var stopRequested atomic.Bool
	runCancelled = func() bool { return stopRequested.Load() || ctx.Err() != nil }
	watchCtx, cancelWatch := context.WithCancel(ctx)
	var compacting atomic.Bool
	compact := func(tip, trigger string) (string, error) {
		compacting.Store(true)
		defer compacting.Store(false)
		return compaction.Run(workCtx, e.Workspace, lookup.SessionID, tip,
			trigger, spec, credentials, e.Model, handle, e.Redis)
	}
	watchDone := make(chan struct{})
	activeHandle := handle
	go func() {
		defer close(watchDone)
		observedStop = activeHandle.WatchStop(watchCtx, claim.Request.RunID, compacting.Load, func() { stopRequested.Store(true); cancelWork() })
	}()
	runStarted := time.Now()
	observability.RunStart(spec.Headless, resuming)
	defer func() {
		status := runStatus
		if runErr != nil && headless {
			status = "failed"
		}
		observability.RunEnd(status, time.Since(runStarted))
	}()
	stop := make(chan struct{})
	done := make(chan struct{})
	var stopOnce sync.Once
	stopRenew = func() {
		stopOnce.Do(func() { close(stop); cancelWatch(); cancelWork() })
		<-done
		<-watchDone
	}
	go func() {
		defer close(done)
		ticker := time.NewTicker(10 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-stop:
				return
			case <-ticker.C:
				_ = e.Redis.Heartbeat(ctx, e.RunnerID)
				_ = activeHandle.Renew(ctx, e.UserLimit)
			}
		}
	}()
	if !resuming && claim.Request.Input != nil && claim.Request.Input.StartReason == "manual-compaction" {
		_, compactErr := compact(spec.BranchTip, "manual")
		status, reason := "completed", "completed"
		if compactErr != nil {
			if errors.Is(compactErr, context.Canceled) && workCtx.Err() != nil {
				status, reason = "interrupted", "user_cancel"
			} else if errors.Is(compactErr, compaction.ErrSkipped) {
				status, reason = "failed", "compaction_skipped"
			} else {
				status, reason = "failed", "compaction_error"
			}
		}
		if workCtx.Err() != nil {
			_, _, err := handle.DrainRunCommands(ctx, claim.Request.RunID, spec.BranchTip, true)
			if err != nil {
				return err
			}
		}
		finished := handle
		handle = nil
		err := endOwned(ctx, finished, sessions.RunOutcome{Status: status, FinishReason: reason, CompactionRun: true})
		if err == nil {
			runStatus = status
		}
		return err
	}
	var hookExecutor hooks.Executor
	if executor, ok := tool.(hooks.Executor); ok {
		hookExecutor = executor
	}
	hookConfigs, err := e.Server.GetHookConfigs(ctx, lookup)
	if err != nil {
		select {
		case <-time.After(200 * time.Millisecond):
		case <-ctx.Done():
			return ctx.Err()
		}
		hookConfigs, err = e.Server.GetHookConfigs(ctx, lookup)
		if err != nil {
			finished := handle
			handle = nil
			runStatus = "failed"
			return errors.Join(fmt.Errorf("load hook configs: %w", err), endOwned(ctx, finished, sessions.RunOutcome{Status: "failed", FinishReason: "hook_config_error"}))
		}
	}
	hookRunner := hooks.New(hookConfigs, hookExecutor)
	workCtx = context.WithValue(workCtx, hookConfigKey{}, hookConfigs)
	// Pending child questions belong to the selected branch, not whichever
	// physical branch happened to be active before this admission.
	if spec.BranchTip != "" {
		history.ActiveBranch = spec.BranchTip
	}
	chatInput := claim.Request.Input
	if resuming {
		chatInput = nil
	}
	childContinuation := false
	if tip, result, resumed, resumeErr := func() (string, ToolResult, bool, error) {
		if resuming {
			return "", ToolResult{}, false, nil
		}
		return e.resumeChild(workCtx, handle, tool,
			claim.Request.RunID, lastRootMessageTip(history.ActiveBranchEntries()), history)
	}(); resumed {
		// Python resumes the child directly, then the parent with message=None.
		// Neither continuation runs ChatStart for the original root message.
		childContinuation = true
		if resumeErr != nil {
			return resumeErr
		}
		if result.Interrupted {
			return errors.New("child execution state is unknown")
		}
		if result.Pause != nil {
			finished := handle
			handle = nil
			err := endOwned(ctx, finished, pausedOutcome(result.Pause))
			if err == nil {
				runStatus = "waiting_for_input"
			}
			return err
		}
		history, err = sessions.ReadRootHistoryAt(e.Workspace, lookup.SessionID)
		if err != nil {
			return err
		}
		spec.BranchTip = tip
		if tip != "" {
			history.ActiveBranch = tip
		}
		chatInput = nil // the answer belongs to the child, not a new root turn.
	}
	if _, pendingPause, _, _, pending := pendingChild(history); pending > 0 {
		finished := handle
		handle = nil
		err := endOwned(ctx, finished, pausedOutcome(pendingPause.PauseToolData))
		if err == nil {
			runStatus = "waiting_for_input"
		}
		return err
	}
	if spec.BranchTip != "" {
		history.ActiveBranch = spec.BranchTip
	}
	branchTip := history.ActiveBranch
	atoms, err := e.Server.LoadContextAtoms(ctx, lookup)
	if err != nil {
		return err
	}
	contextRecords, err := contextprojection.Project(atoms, history)
	if err != nil {
		return err
	}
	for _, record := range contextRecords {
		record.ParentID = branchTip
		written, err := handle.Append(ctx, record)
		if err != nil {
			return err
		}
		branchTip = written.ID
		history.Entries = append(history.Entries, written)
		history.ActiveBranch = written.ID
	}
	if input := chatInput; input != nil && len(input.Message) > 0 && string(input.Message) != "null" {
		alreadyWritten := false
		if input.ClientRequestID != "" {
			for _, entry := range history.ActiveBranchEntries() {
				var id string
				_ = json.Unmarshal(entry.Extra["client_request_id"], &id)
				if entry.Kind == "message" && id == input.ClientRequestID {
					alreadyWritten = true
					break
				}
			}
		}
		if !alreadyWritten && input.CommandID != "" {
			for _, entry := range history.ActiveBranchEntries() {
				var commandID string
				_ = json.Unmarshal(entry.Extra["command_id"], &commandID)
				if entry.Kind != "message" || entry.LoopName != "root" || commandID != input.CommandID {
					continue
				}
				var message struct {
					Role string `json:"role"`
				}
				if json.Unmarshal(entry.Message, &message) == nil && message.Role == "user" {
					// The late supplement already supplied this queue item.
					// Keep its current descendants (including fresh Context),
					// rather than appending Q again or rewinding to its ID.
					alreadyWritten = true
					break
				}
			}
		}
		if !alreadyWritten {
			var runtimeContent any
			if err := json.Unmarshal(input.Message, &runtimeContent); err != nil {
				return fmt.Errorf("invalid run input message: %w", err)
			}
			originalContent := runtimeContent
			runtimeContent, err = prepareInput(workCtx, runtimeContent)
			if err != nil {
				return err
			}
			displayContent := runtimeContent
			if len(input.DisplayMessage) > 0 && string(input.DisplayMessage) != "null" {
				var originalDisplay any
				if err := json.Unmarshal(input.DisplayMessage, &originalDisplay); err != nil {
					return fmt.Errorf("invalid run display message: %w", err)
				}
				if !reflect.DeepEqual(originalDisplay, originalContent) {
					displayContent, err = prepareInput(workCtx, originalDisplay)
					if err != nil {
						return err
					}
				}
			}
			message := map[string]any{"role": "user", "content": displayContent, "_display_content": displayContent}
			// Only the normalized identities are historical display metadata.
			// Frozen authoritative content stays in run_start's Raw RunSpec.
			refs := spec.TopicAssetRefs
			if len(refs) == 0 {
				refs = input.TopicAssetRefs
			}
			if len(refs) > 0 && string(refs) != "null" {
				message["topic_asset_refs"] = refs
			}
			if !reflect.DeepEqual(runtimeContent, displayContent) {
				message["_runtime_content"] = runtimeContent
			}
			raw, err := json.Marshal(message)
			if err != nil {
				return err
			}
			entry := sessions.Entry{Kind: "message", ID: newID("msg"), ParentID: branchTip,
				LoopName: "root", Timestamp: time.Now().UTC().Format("2006-01-02T15:04:05.000000+00:00"), Message: raw}
			if input.ClientRequestID != "" {
				requestID, _ := json.Marshal(input.ClientRequestID)
				entry.Extra = map[string]json.RawMessage{"client_request_id": requestID}
			}
			if input.CommandID != "" {
				if entry.Extra == nil {
					entry.Extra = map[string]json.RawMessage{}
				}
				entry.Extra["command_id"], _ = json.Marshal(input.CommandID)
			}
			written, err := handle.Append(ctx, entry)
			if err != nil {
				return err
			}
			branchTip = written.ID
			history.Entries = append(history.Entries, written)
			history.ActiveBranch = written.ID
		}
	}
	messages := modelHistory(history.ActiveBranchEntries())
	if len(messages) == 0 {
		if len(spec.Message) == 0 || string(spec.Message) == "null" {
			return errors.New("run has no user message")
		}
		var content any
		if json.Unmarshal(spec.Message, &content) != nil {
			return errors.New("run has invalid user message")
		}
		messages = append(messages, map[string]any{"role": "user", "content": content})
	}
	if !resuming && !childContinuation && ((len(spec.Message) != 0 && string(spec.Message) != "null") || claim.Request.NotificationID != "") {
		var content any
		activeEntries := history.ActiveBranchEntries()
		for index := len(activeEntries) - 1; index >= 0; index-- {
			entry := activeEntries[index]
			if entry.Kind != "message" || entry.LoopName != "root" {
				continue
			}
			var message map[string]any
			if json.Unmarshal(entry.Message, &message) == nil && message["role"] == "user" {
				content = message["content"]
				if runtimeContent, ok := message["_runtime_content"]; ok {
					content = runtimeContent
				}
				break
			}
		}
		if content == nil && claim.Request.NotificationID == "" && len(spec.Message) != 0 {
			_ = json.Unmarshal(spec.Message, &content)
		}
		startHook := hookRunner.Run(ctx, hooks.Event{Name: "ChatStart", SessionID: lookup.SessionID, Message: messageText(content)})
		if startHook.Decision == "deny" {
			reason := startHook.Reason
			if reason == "" {
				reason = "本条消息被 ChatStart hook 拒绝"
			}
			if _, err := appendMessage(ctx, handle, branchTip, map[string]any{"role": "assistant", "content": reason}); err != nil {
				return err
			}
			finished := handle
			handle = nil
			outcome := sessions.RunOutcome{Status: "completed", FinishReason: "chat_start_denied"}
			if headless {
				outcome.Status = "failed"
				outcome.StructuredResult = headlessEndResult(reason, outputSchema, "")
			}
			err := endOwned(ctx, finished, outcome)
			if err == nil {
				runStatus = outcome.Status
			}
			return err
		}
	}
	prompt := spec.SystemPrompt
	maxTurns := spec.MaxTurns
	imageCache := map[string]string{}
	noToolRetries := 0
	compactedThisRun := false
	lastOutput := ""
	var toolCallLog []string
	if maxTurns < 1 {
		maxTurns = 300
	}
	drainInputs := func() (int, bool, error) {
		entries, stopped, err := handle.DrainRunCommands(ctx, claim.Request.RunID, branchTip, false)
		for _, entry := range entries {
			branchTip = entry.ID
			var message map[string]any
			if json.Unmarshal(entry.Message, &message) == nil {
				messages = append(messages, modelMessage(message))
			}
		}
		if err != nil {
			// Redis outages leave commands queued, but an invalid command or a
			// failed durable append must end this owned run visibly.
			var networkErr net.Error
			var urlErr *url.Error
			if !errors.As(err, &networkErr) && !errors.As(err, &urlErr) &&
				!errors.Is(err, context.DeadlineExceeded) {
				return len(entries), stopped, err
			}
			if e.Logger != nil {
				e.Logger.Warn("command stream unavailable", "session_id", lookup.SessionID, "error_type", fmt.Sprintf("%T", err))
			}
			return len(entries), workCtx.Err() != nil, nil
		}
		return len(entries), stopped || workCtx.Err() != nil, nil
	}
	rehydrateAfterCompaction := func(compactTip string) error {
		branchTip = compactTip
		fresh, err := sessions.ReadRootHistoryAt(e.Workspace, lookup.SessionID)
		if err != nil {
			return err
		}
		// Forced compaction removes the representation, not this run's frozen
		// assembly. Match Python's rehydrator without re-running any loader.
		rehydrated, err := contextprojection.Project(atoms, fresh)
		if err != nil {
			return err
		}
		for _, record := range rehydrated {
			record.ParentID = branchTip
			written, err := handle.Append(ctx, record)
			if err != nil {
				return err
			}
			branchTip = written.ID
			fresh.Entries = append(fresh.Entries, written)
			fresh.ActiveBranch = written.ID
		}
		messages = modelHistory(fresh.ActiveBranchEntries())
		return nil
	}
	// The plan model must never hold up an ordinary LLM/tool step. Keep only
	// the newest queued conversation, then join the worker before run_end.
	type reviewRequest struct {
		conversation []any
		trigger      string
	}
	reviewCtx, cancelReview := context.WithCancel(workCtx)
	reviewRequests := make(chan reviewRequest, 1)
	var reviewMu sync.Mutex
	var reviewResults []sessions.Entry
	reviewDone := make(chan struct{})
	files, trackPlan := tool.(plan.Files)
	trackPlan = trackPlan && spec.Mode == "executing" && spec.PlanProgressProvider.Model != ""
	go func() {
		defer close(reviewDone)
		if !trackPlan {
			return
		}
		for request := range reviewRequests {
			if reviewCtx.Err() != nil {
				return
			}
			record, err := plan.Review(reviewCtx, files, e.Model, spec, credentials, request.conversation, request.trigger)
			if err != nil {
				if e.Logger != nil {
					e.Logger.Warn("plan review failed", "session_id", lookup.SessionID, "error_type", fmt.Sprintf("%T", err))
				}
				continue
			}
			if record != nil {
				reviewMu.Lock()
				reviewResults = append(reviewResults, *record)
				reviewMu.Unlock()
			}
		}
	}()
	reviewClosed := false
	scheduleReview := func(trigger string) {
		if !trackPlan || reviewClosed {
			return
		}
		request := reviewRequest{conversation: append([]any(nil), messages...), trigger: trigger}
		select {
		case reviewRequests <- request:
		default:
			select {
			case <-reviewRequests:
			default:
			}
			select {
			case reviewRequests <- request:
			default:
			}
		}
	}
	collectReviews := func() error {
		reviewMu.Lock()
		pending := reviewResults
		reviewResults = nil
		reviewMu.Unlock()
		for _, record := range pending {
			record.ID = newID("plan")
			record.ParentID = branchTip
			written, err := handle.Append(ctx, record)
			if err != nil {
				return err
			}
			branchTip = written.ID
		}
		return nil
	}
	finalizeReviews := func() error {
		if handle.Rewound() {
			// A rewind moved the branch: a plan update appended now would hang
			// off the abandoned tip and undo the rewind, so drop pending reviews.
			if !reviewClosed {
				cancelReview()
				close(reviewRequests)
				reviewClosed = true
				<-reviewDone
			}
			return nil
		}
		if trackPlan && !reviewClosed {
			scheduleReview("finalize")
			close(reviewRequests)
			reviewClosed = true
			<-reviewDone
		}
		return collectReviews()
	}
	defer func() {
		if runErr != nil && handle != nil && !reviewClosed {
			_ = finalizeReviews()
		}
		cancelReview()
		if !reviewClosed {
			close(reviewRequests)
		}
		<-reviewDone
	}()
	planSnapshot := func() map[string]string {
		files, ok := tool.(plan.Files)
		if !ok || spec.Mode != "executing" {
			return nil
		}
		return plan.Snapshot(ctx, files)
	}
	endRun := func(outcome sessions.RunOutcome) error {
		if _, _, err := drainInputs(); err != nil {
			return err
		}
		if err := finalizeReviews(); err != nil {
			return err
		}
		outcome.PlanStatuses = planSnapshot()
		finished := handle
		handle = nil
		return endOwned(ctx, finished, outcome)
	}
	finishAndCompact := func(outcome sessions.RunOutcome) error {
		if _, _, err := drainInputs(); err != nil {
			return err
		}
		if err := finalizeReviews(); err != nil {
			return err
		}
		outcome.PlanStatuses = planSnapshot()
		snapshotCurrent(handle)
		outcome = afterSnapshotOutcome(outcome)
		if state := CWDStateFromContext(ctx); state != nil {
			cwd := state.Get()
			outcome.WorkspaceCWD = &cwd
		}
		if err := handle.AppendEnd(ctx, outcome); err != nil {
			return err
		}
		runStatus = outcome.Status
		// After a rewind, compacting the old tip would reactivate the abandoned branch.
		if !compactedThisRun && !handle.Rewound() {
			if _, err := compact(branchTip, "auto"); err != nil && !errors.Is(err, compaction.ErrSkipped) && e.Logger != nil {
				e.Logger.Warn("automatic compaction failed", "session_id", lookup.SessionID, "error_type", fmt.Sprintf("%T", err))
			}
		}
		if workCtx.Err() != nil {
			_, _, _ = handle.DrainRunCommands(ctx, claim.Request.RunID, branchTip, true)
		}
		stopRenew()
		finished := handle
		handle = nil
		_ = finished.Close(ctx)
		return nil
	}
	mcpIdentities := catalogMCPIdentities(spec.MCPToolSnapshot)
	lastTurnID := ""
	firstIndex := 0
	if resuming {
		state := handle.ResumeFrom
		lastTurnID = state.TurnID
		firstIndex, maxTurns = state.StepIndex+1, state.TurnLimit
		prompt, compactedThisRun, noToolRetries = state.SystemPrompt, state.Compacted, state.NoToolRetries
		lastOutput, toolCallLog = state.LastOutput, state.ToolCallLog
	}
	for index := firstIndex; index < maxTurns; index++ {
		if index > 0 && e.draining.Load() {
			// Join existing reviews without running the run-end finalize hook.
			if !reviewClosed {
				close(reviewRequests)
				reviewClosed = true
				<-reviewDone
			}
			if err := collectReviews(); err != nil {
				return err
			}
			cwd, workspaceRoot := CWDStateFromContext(ctx).Paths()
			state := sessions.StepBoundary{RunID: claim.Request.RunID, StepIndex: index - 1, TurnLimit: maxTurns, TurnID: lastTurnID,
				BranchTip: branchTip, SystemPrompt: prompt, Compacted: compactedThisRun,
				NoToolRetries: noToolRetries, LastOutput: lastOutput, ToolCallLog: toolCallLog, CWD: cwd, WorkspaceRoot: workspaceRoot}
			record, err := sessions.StepEntry("step_end", state)
			if err != nil {
				return err
			}
			written, err := handle.Append(ctx, record)
			if err != nil {
				return err
			}
			var encrypted string
			if runtimeEnv != nil || secrets.RegistryToken != "" {
				encrypted, err = serviceauth.EncryptRuntimeSecrets(e.ServiceKey, lookup.SessionID, claim.Request.RunID, secrets)
				if err != nil {
					return err
				}
			}
			request := runner.RunRequest{SessionID: lookup.SessionID, UserID: lookup.UserID,
				RunID: claim.Request.RunID, Kind: "resume", HandoffLogSeq: written.LogSeq, RuntimeEnv: encrypted}
			// Redis may be temporarily down. Keep ownership and retry without an upper drain limit.
			for {
				if _, err = e.Redis.SubmitRun(ctx, request); err == nil {
					break
				}
				select {
				case <-ctx.Done():
					return ctx.Err()
				case <-time.After(time.Second):
				}
			}
			observability.Handoff()
			stopRenew()
			finished := handle
			handle = nil
			runStatus = "handoff"
			_ = finished.Close(ctx)
			return nil
		}
		completions, err := handle.TakeBackgroundNotifications(ctx, e.Workspace, lookup.SessionID)
		if err != nil {
			return err
		}
		for _, entry := range completions {
			branchTip = entry.ID
			var message map[string]any
			if json.Unmarshal(entry.Message, &message) == nil {
				messages = append(messages, modelMessage(message))
			}
		}
		if err := collectReviews(); err != nil {
			return err
		}
		_, stopped, err := drainInputs()
		if err != nil {
			return err
		}
		if stopped {
			return endRun(sessions.RunOutcome{Status: "interrupted", FinishReason: "user_stop"})
		}
		if spec.CompactionRatio > 0 && !compactedThisRun {
			if compactTip, compactErr := compact(branchTip, "auto"); compactErr == nil {
				compactedThisRun = true
				if err := rehydrateAfterCompaction(compactTip); err != nil {
					return err
				}
			} else if errors.Is(compactErr, context.Canceled) && workCtx.Err() != nil {
				if _, _, err := handle.DrainRunCommands(ctx, claim.Request.RunID, branchTip, true); err != nil {
					return err
				}
				return endRun(sessions.RunOutcome{Status: "interrupted", FinishReason: "user_stop"})
			} else if !errors.Is(compactErr, compaction.ErrSkipped) && e.Logger != nil {
				e.Logger.Warn("pre-request compaction failed", "session_id", lookup.SessionID, "error_type", fmt.Sprintf("%T", compactErr))
			}
		}
		stepStarted := time.Now()
		if updated, err := e.Server.RenderSystemSections(ctx, lookup, spec); err == nil && updated != "" {
			prompt = updated
		}
		boundary := sessions.StepBoundary{
			RunID: claim.Request.RunID, StepIndex: index, TurnLimit: maxTurns,
			TurnID: newID("turn"), BranchTip: branchTip,
		}
		step, err := sessions.StepEntry("step_start", boundary)
		if err != nil {
			return err
		}
		if index == 0 && !resuming {
			var memoryHitIDs []int64
			for _, atom := range atoms {
				if atom.Name == "memory" && atom.Status == "present" {
					memoryHitIDs = append(memoryHitIDs, atom.MemoryHitIDs...)
				}
			}
			if len(memoryHitIDs) > 0 {
				slices.Sort(memoryHitIDs)
				memoryHitIDs = slices.Compact(memoryHitIDs)
				if step.Extra == nil {
					step.Extra = map[string]json.RawMessage{}
				}
				step.Extra["memory_hit_ids"], _ = json.Marshal(memoryHitIDs)
			}
		}
		start, err := handle.Append(ctx, step)
		if err != nil {
			return err
		}
		conversation, err := prepareConversation(prompt, messages, spec.Provider, credentials.LLMAPIBase, e.Workspace, lookup.SessionID, imageCache)
		if err != nil {
			return err
		}
		tools := decodeModelTools(spec.Tools)
		llmCtx, finishLLM := e.Tracing.Start(workCtx, "llm.request", "llm.response", lookup.SessionID, claim.Request.RunID,
			map[string]any{"model": spec.Provider.Model, "message_count": len(conversation), "tool_count": len(tools)})
		var deltaSeq uint64
		request := spec.Provider.Request(llm.Request{
			URL: credentials.LLMAPIBase, APIKey: credentials.LLMAPIKey,
			Messages: conversation, Tools: tools,
			Headers: credentials.LLMHeaders, ExtraBody: credentials.LLMExtraBody,
			PayloadImageRefs: payloadImageRefs(lookup.SessionID, imageCache),
		})
		onDelta := func(delta llm.DeltaEvent) {
			if delta.Reset {
				deltaSeq = 0
				_ = e.Redis.Publish(llmCtx, runner.Event{SessionID: lookup.SessionID,
					Kind: "llm_reset", StepLogSeq: start.LogSeq})
				return
			}
			deltaSeq++
			payload, _ := json.Marshal(delta)
			_ = e.Redis.Publish(llmCtx, runner.Event{SessionID: lookup.SessionID,
				Kind: "llm_delta", StepLogSeq: start.LogSeq, DeltaSeq: deltaSeq, Payload: payload})
		}
		answer, err := e.Model.Complete(llmCtx, request, onDelta)
		overflowFailure := ""
		traceClosed := false
		if errors.Is(err, llm.ErrContextLengthExceeded) && workCtx.Err() == nil {
			finishLLM(map[string]any{"status": "context_overflow"})
			traceClosed = true
			compactTip, compactErr := compact(branchTip, "forced_retry")
			if compactErr == nil {
				compactedThisRun = true
				if err = rehydrateAfterCompaction(compactTip); err != nil {
					return err
				}
				retry, prepareErr := prepareConversation(prompt, messages, spec.Provider, credentials.LLMAPIBase, e.Workspace, lookup.SessionID, imageCache)
				if prepareErr != nil {
					return prepareErr
				}
				request.Messages = retry
				deltaSeq = 0
				_ = e.Redis.Publish(workCtx, runner.Event{SessionID: lookup.SessionID,
					Kind: "llm_reset", StepLogSeq: start.LogSeq})
				llmCtx, finishLLM = e.Tracing.Start(workCtx, "llm.request", "llm.response", lookup.SessionID, claim.Request.RunID,
					map[string]any{"model": spec.Provider.Model, "message_count": len(retry), "tool_count": len(tools)})
				traceClosed = false
				answer, err = e.Model.Complete(llmCtx, request, onDelta)
				if errors.Is(err, llm.ErrContextLengthExceeded) {
					overflowFailure = "上下文整理后仍超出模型限制，请开启新会话"
				}
			} else {
				overflowFailure = "当前对话超出模型上下文限制，请开启新会话"
				if !errors.Is(compactErr, compaction.ErrSkipped) && e.Logger != nil {
					e.Logger.Warn("forced compaction failed", "session_id", lookup.SessionID, "error_type", fmt.Sprintf("%T", compactErr))
				}
			}
		}
		if err == nil && strings.TrimSpace(answer.Content) == "" && len(answer.ToolCalls) == 0 {
			err = errors.New("模型未返回有效内容，请重试")
		}
		if err != nil {
			if workCtx.Err() == nil {
				runStatus = "failed"
			}
			if !traceClosed {
				finishLLM(map[string]any{"status": "error"})
			}
			var partialErr error
			branchTip, partialErr = appendInterruptedAssistant(ctx, handle, "root", branchTip, boundary.TurnID, "", answer, workCtx.Err() != nil, func(message map[string]any) { mcpIdentities.annotateAssistant(message, spec.ToolNames) })
			if partialErr != nil {
				return errors.Join(err, partialErr)
			}
			if overflowFailure != "" && workCtx.Err() == nil {
				boundary.BranchTip = branchTip
				endStep, _ := sessions.StepEntry("step_end", boundary)
				if _, appendErr := handle.Append(ctx, endStep); appendErr != nil {
					return appendErr
				}
				return endRun(sessions.RunOutcome{Status: "failed", FinishReason: "context_length_exceeded", Error: overflowFailure})
			}
			if workCtx.Err() != nil {
				boundary.BranchTip = branchTip
				endStep, _ := sessions.StepEntry("step_end", boundary)
				if _, appendErr := handle.Append(ctx, endStep); appendErr != nil {
					return appendErr
				}
				if _, _, drainErr := drainInputs(); drainErr != nil {
					return drainErr
				}
				return endRun(sessions.RunOutcome{Status: "interrupted", FinishReason: "user_stop"})
			}
			return err
		}
		finishLLM(map[string]any{"status": "ok", "content_len": len([]rune(answer.Content)), "tool_call_count": len(answer.ToolCalls)})
		lastOutput = answer.Content
		argumentFailures := sanitizeToolArguments(&answer)
		assistantMessage := answerMessage(answer)
		mcpIdentities.annotateAssistant(assistantMessage, spec.ToolNames)
		assistant, err := appendMessageWithID(ctx, handle, branchTip, boundary.TurnID, assistantMessage)
		if err != nil {
			return err
		}
		branchTip = assistant.ID
		messages = append(messages, modelMessage(answerMessage(answer)))
		var pause map[string]any
		var terminal map[string]any

		childResults := make(map[string]ToolResult)
		childStarted := make(map[string]time.Time)
		pausedChild := false
		for callIndex, call := range answer.ToolCalls {
			// Only adjacent forks run together. Earlier tool results must be in
			// the history summary supplied to a later fork.
			if pause == nil && terminal == nil && spec.ToolNames[call.Function.Name] == "fork:Agent" &&
				(callIndex == 0 || spec.ToolNames[answer.ToolCalls[callIndex-1].Function.Name] != "fork:Agent") {
				var children sync.WaitGroup
				var childMu sync.Mutex
				for next := callIndex; next < len(answer.ToolCalls) && spec.ToolNames[answer.ToolCalls[next].Function.Name] == "fork:Agent"; next++ {
					childCall := answer.ToolCalls[next]
					if failure, invalid := argumentFailures[childCall.ID]; invalid {
						childMu.Lock()
						childResults[childCall.ID] = failure
						childMu.Unlock()
						continue
					}
					children.Add(1)
					childStarted[childCall.ID] = time.Now()
					go func(call llm.ToolCall) {
						defer children.Done()
						var childArgs map[string]any
						if json.Unmarshal([]byte(call.Function.Arguments), &childArgs) != nil {
							childArgs = map[string]any{}
						}
						result, _ := callWithHooks(workCtx, hookRunner, lookup.SessionID, "fork:Agent", childArgs,
							func(args map[string]any) ToolResult {
								childTool, openErr := e.NewTools(workCtx, spec, credentials, env)
								if openErr != nil {
									return ToolResult{Output: "子智能体执行环境暂不可用", IsError: true}
								}
								defer childTool.Close()
								return e.runChild(workCtx, handle, childTool, spec, credentials,
									claim.Request.RunID, branchTip, messages, call.ID, args)
							})
						childMu.Lock()
						childResults[call.ID] = result
						childMu.Unlock()
					}(childCall)
				}
				children.Wait()
			}
			var args map[string]any
			if json.Unmarshal([]byte(call.Function.Arguments), &args) != nil {
				args = map[string]any{}
			}
			name := spec.ToolNames[call.Function.Name]
			displayName := name
			if displayName == "" {
				displayName = call.Function.Name
			}
			toolCallLog = append(toolCallLog, fmt.Sprintf("%d. %s - %s", len(toolCallLog)+1, displayName, clipText(call.Function.Arguments, 80)))
			toolStarted := time.Now()
			if started, ok := childStarted[call.ID]; ok {
				toolStarted = started
			}
			toolCtx, finishTool := e.Tracing.Start(workCtx, "tool.start", "tool.end", lookup.SessionID, claim.Request.RunID,
				map[string]any{"tool_name": displayName, "tool_call_id": call.ID, "argument_keys": argumentKeys(args)})
			var result ToolResult
			if workCtx.Err() != nil {
				result = ToolResult{Output: "已停止", IsError: true}
			} else if _, launched := childResults[call.ID]; terminal != nil || (pause != nil && !(name == "fork:Agent" && launched)) {
				message := "已提交最终结果，其余工具未执行"
				if pause != nil {
					message = "正在等待用户回答，其余工具未执行"
				}
				result = ToolResult{Output: message, IsError: true}
			} else if failure, invalid := argumentFailures[call.ID]; invalid {
				result = failure
			} else if name == "" {
				message := fmt.Sprintf("Tool '%s' is not registered. 请先调用加载工具来激活工具，然后再重试。", call.Function.Name)
				payload, _ := json.Marshal(map[string]string{"error": message})
				result = ToolResult{Output: string(payload), IsError: true}
			} else if name == "fork:Agent" {
				result = childResults[call.ID]
			} else if name == "workflow:run" {
				result, args = callWithHooks(toolCtx, hookRunner, lookup.SessionID, name, args, func(args map[string]any) ToolResult {
					return e.runWorkflow(toolCtx, handle, tool, spec, credentials, env,
						claim.Request.RunID, branchTip, messages, call.ID, args)
				})
			} else {
				result, args = callTool(toolCtx, tool, hookRunner, lookup.SessionID, "root", name, call.ID, args)
			}
			if name == "builtin:BgBash" && !result.IsError && !result.Interrupted {
				e.publishBackgroundStarted(toolCtx, lookup.SessionID, "root", args, result)
			}
			toolStatus := "ok"
			if result.IsError || result.Interrupted {
				toolStatus = "error"
			}
			finishTool(map[string]any{"status": toolStatus, "is_error": result.IsError})
			if result.Pause != nil {
				if pause == nil {
					pause = result.Pause
				}
				if name == "fork:Agent" {
					pausedChild = true
					if callIndex+1 < len(answer.ToolCalls) && spec.ToolNames[answer.ToolCalls[callIndex+1].Function.Name] == "fork:Agent" {
						continue
					}
				}
			}
			if pausedChild && (result.Pause != nil || name != "fork:Agent") {
				finished := handle
				handle = nil
				err := endOwned(ctx, finished, pausedOutcome(pause))
				if err == nil {
					runStatus = "waiting_for_input"
				}
				return err
			}
			if result.Interrupted {
				return errors.New("tool execution state is unknown")
			}
			var commitFailed bool
			branchTip, err = commitToolRecords(ctx, handle, tool, e.Server, lookup, "root", branchTip, &result)
			if err != nil {
				if errors.Is(err, errWorkspaceCommit) {
					result = ToolResult{Output: "工作目录变更未能确认，请检查当前目录后重试", IsError: true}
					commitFailed = true
				} else {
					return err
				}
			}
			var content any = result.Output
			if len(result.ExtraContent) != 0 {
				parts := []any{map[string]any{"type": "text", "text": result.Output}}
				content = append(parts, result.ExtraContent...)
			}
			message := map[string]any{
				"role": "tool", "tool_call_id": call.ID,
				"name": displayName, "content": content,
			}
			if name != "" {
				message["_duration_ms"] = time.Since(toolStarted).Milliseconds()
				message["_started_at"] = toolStarted.UTC().Format("2006-01-02T15:04:05.000000+00:00")
			}
			if result.IsError {
				message["_error"] = true
			}
			if origin, ok := result.Metadata["skill_origin"].(map[string]any); ok {
				message["_skill_origin"] = origin
			}
			mcpIdentities.annotateResult(message, name, args)
			applyWorkspaceMetadata(message, result.Metadata)
			presentation := normalizeToolPresentation(message)
			entry, err := appendMessage(ctx, handle, branchTip, message)
			if err != nil {
				return err
			}
			branchTip = entry.ID
			branchTip, err = appendToolPresentation(ctx, handle, "root", branchTip, presentation)
			if err != nil {
				return err
			}
			messages = append(messages, modelMessage(message))
			if result.Metadata["workspace_changed"] == true {
				scheduleReview(displayName)
			}
			if result.Pause != nil && pause == nil {
				pause = result.Pause
			}
			if result.Terminal != nil && terminal == nil {
				terminal = result.Terminal
			}
			if commitFailed {
				return endRun(sessions.RunOutcome{Status: "failed", FinishReason: "workspace_commit_failed"})
			}
			if pausedChild && (callIndex+1 == len(answer.ToolCalls) || spec.ToolNames[answer.ToolCalls[callIndex+1].Function.Name] != "fork:Agent") {
				finished := handle
				handle = nil
				err := endOwned(ctx, finished, pausedOutcome(pause))
				if err == nil {
					runStatus = "waiting_for_input"
				}
				return err
			}
		}
		boundary.BranchTip = branchTip
		lastTurnID = boundary.TurnID
		endStep, err := sessions.StepEntry("step_end", boundary)
		if err != nil {
			return err
		}
		if _, err = handle.Append(ctx, endStep); err != nil {
			return err
		}
		if workCtx.Err() != nil {
			if _, _, err := drainInputs(); err != nil {
				return err
			}
			return endRun(sessions.RunOutcome{Status: "interrupted", FinishReason: "user_stop"})
		}
		if len(answer.ToolCalls) == 0 {
			if workCtx.Err() != nil {
				if _, _, err := drainInputs(); err != nil {
					return err
				}
				return endRun(sessions.RunOutcome{Status: "interrupted", FinishReason: "user_stop"})
			}
		}
		_ = start // durable step_start is also the delta cursor for future streaming.
		if terminal != nil {
			structured, err := json.Marshal(terminal)
			if err != nil {
				return err
			}
			status := "completed"
			if message, _ := terminal["err_msg"].(string); strings.TrimSpace(message) != "" {
				status = "failed"
			}
			observability.Step("terminal_tool", time.Since(stepStarted))
			return finishAndCompact(sessions.RunOutcome{Status: status, FinishReason: "terminal_tool", StructuredResult: structured})
		}
		if pause != nil {
			pauseData, err := json.Marshal(pause)
			if err != nil {
				return err
			}
			observability.Step("paused", time.Since(stepStarted))
			err = endRun(sessions.RunOutcome{Status: "waiting_for_input", FinishReason: "paused", PauseToolData: pauseData})
			if err == nil && !runCancelled() {
				runStatus = "paused"
			}
			return err
		}
		if len(answer.ToolCalls) == 0 {
			stopHook := hookRunner.Run(ctx, hooks.Event{Name: "Stop", SessionID: lookup.SessionID, LastText: answer.Content})
			if stopHook.Decision == "deny" {
				if shouldReviewText(answer.Content) {
					scheduleReview("text_output")
				}
				reminder := map[string]any{"role": "user", "content": stopHook.Reason}
				entry, err := appendMessage(ctx, handle, branchTip, reminder)
				if err != nil {
					return err
				}
				branchTip = entry.ID
				messages = append(messages, reminder)
				continue
			}
			if spec.Headless {
				noToolRetries++
				if noToolRetries <= 2 {
					if shouldReviewText(answer.Content) {
						scheduleReview("text_output")
					}
					reminder := map[string]any{"role": "user", "content": "当前是 headless 执行模式，必须调用 submit_result 工具交付最终结果。如果无法完成，请在 err_msg 字段写明原因。"}
					entry, err := appendMessage(ctx, handle, branchTip, reminder)
					if err != nil {
						return err
					}
					branchTip = entry.ID
					messages = append(messages, reminder)
					if index+1 >= maxTurns {
						maxTurns = index + 2
					}
					continue
				}
				result := map[string]any{"description": "提交缺失", "err_msg": "未通过 submit_result 交付最终结果"}
				if len(spec.OutputSchema) == 0 || string(spec.OutputSchema) == "null" {
					result["result"] = answer.Content
				}
				structured, _ := json.Marshal(result)
				return finishAndCompact(sessions.RunOutcome{Status: "failed", FinishReason: "missing_result", StructuredResult: structured})
			}
			if count, stopped, err := drainInputs(); err != nil {
				return err
			} else if stopped {
				return endRun(sessions.RunOutcome{Status: "interrupted", FinishReason: "user_stop"})
			} else if count > 0 {
				if shouldReviewText(answer.Content) {
					scheduleReview("text_output")
				}
				if index+1 >= maxTurns {
					maxTurns = index + 2
				}
				observability.Step("supplement", time.Since(stepStarted))
				continue
			}
			observability.Step("completed", time.Since(stepStarted))
			if workCtx.Err() != nil {
				if _, _, err := drainInputs(); err != nil {
					return err
				}
				return endRun(sessions.RunOutcome{Status: "interrupted", FinishReason: "user_stop"})
			}
			return finishAndCompact(sessions.RunOutcome{Status: "completed", FinishReason: "completed"})
		}
		observability.Step("tools", time.Since(stepStarted))
	}
	summary := fmt.Sprintf("⚠️ 因达到 %d 轮执行上限，智能体被中断。\n共记录 %d 次工具调用。", maxTurns, len(toolCallLog))
	if strings.TrimSpace(lastOutput) != "" {
		summary += "\n最后输出预览:\n  " + clipText(lastOutput, 500)
	}
	summary += "\n工具调用记录:"
	for _, item := range toolCallLog {
		summary += "\n" + item
	}
	if entry, appendErr := appendMessage(ctx, handle, branchTip, map[string]any{"role": "assistant", "content": summary}); appendErr != nil {
		return appendErr
	} else {
		branchTip = entry.ID
		messages = append(messages, map[string]any{"role": "assistant", "content": summary})
	}
	var structured json.RawMessage
	if headless {
		structured = headlessEndResult(summary, outputSchema, "")
	}
	return endRun(sessions.RunOutcome{Status: "failed", FinishReason: "max_turns", StructuredResult: structured})
}

func shouldReviewText(output string) bool {
	text := strings.TrimSpace(output)
	return utf8.RuneCountInString(text) > 200 && !strings.HasSuffix(text, "?") && !strings.HasSuffix(text, "？")
}

func clipText(value string, limit int) string {
	runes := []rune(strings.Join(strings.Fields(value), " "))
	if len(runes) > limit {
		return string(runes[:limit]) + "…"
	}
	return string(runes)
}

func headlessEndResult(output string, schema json.RawMessage, diagnostic string) json.RawMessage {
	message := "未通过 submit_result 交付最终结果"
	description := "提交缺失"
	if strings.TrimSpace(output) == "" {
		message = diagnostic
	}
	result := map[string]any{"description": description, "err_msg": message}
	if len(schema) == 0 || string(schema) == "null" {
		result["result"] = output
	}
	data, _ := json.Marshal(result)
	return data
}

func headlessExceptionResult(err error, schema json.RawMessage) json.RawMessage {
	message := llm.SafeProviderErrorMessage(err)
	if message == "" {
		message = "服务暂时不可用，请稍后重试。"
	}
	if errors.Is(err, llm.ErrContextLengthExceeded) {
		message = "当前对话超出模型上下文限制，请开启新会话"
	}
	if errors.Is(err, llm.ErrIdle) {
		message = "模型响应超时，请稍后重试"
	}
	result := map[string]any{"description": "执行失败", "err_msg": message}
	if len(schema) == 0 || string(schema) == "null" {
		result["result"] = ""
	}
	data, _ := json.Marshal(result)
	return data
}

func retryablePreclaim(err error) bool {
	var status *serverapi.StatusError
	if errors.As(err, &status) {
		return status.Code >= 500 || status.Code == 429
	}
	var network net.Error
	var request *url.Error
	return errors.Is(err, errDraining) || errors.Is(err, runner.ErrUserLimit) || errors.Is(err, runner.ErrLeaseHeld) || errors.Is(err, context.DeadlineExceeded) ||
		errors.Is(err, runner.ErrBackgroundPending) ||
		errors.Is(err, sessions.ErrHistoryBusy) ||
		errors.As(err, &network) || errors.As(err, &request)
}

func argumentKeys(arguments map[string]any) []string {
	keys := make([]string, 0, len(arguments))
	for key := range arguments {
		keys = append(keys, key)
	}
	slices.Sort(keys)
	return keys
}

// History stores UI metadata alongside messages. Providers receive only the
// OpenAI message fields; in particular _error and timing are projection data.
func modelMessage(message map[string]any) map[string]any {
	result := make(map[string]any)
	for _, key := range []string{"role", "content", "tool_calls", "tool_call_id", "name", "_reasoning", "_reasoning_details", "reasoning_details"} {
		if value, ok := message[key]; ok {
			result[key] = value
		}
	}
	if calls, ok := result["tool_calls"].([]any); ok {
		clean := make([]any, 0, len(calls))
		for _, raw := range calls {
			call, _ := raw.(map[string]any)
			clean = append(clean, map[string]any{"id": call["id"], "type": call["type"], "function": call["function"]})
		}
		result["tool_calls"] = clean
	}
	if runtime, ok := message["_runtime_content"]; ok {
		result["content"] = runtime
	}
	return result
}

// prepareConversation supplies the session-owned image resolver to the shared
// provider message boundary. Root and child requests use the same conversion.
func prepareConversation(prompt string, messages []any, provider serverapi.Provider,
	apiBase, workspace, sessionID string, imageCache map[string]string) ([]any, error) {
	input := make([]any, 0, len(messages)+1)
	input = append(input, map[string]any{"role": "system", "content": prompt})
	input = append(input, messages...)
	options := provider.MessageOptions(apiBase)
	options.ResolveImageURL = func(url string) (string, error) {
		if !strings.HasPrefix(url, "/api/sessions/") {
			return url, nil
		}
		prefix := "/api/sessions/" + sessionID + "/media/"
		if !strings.HasPrefix(url, prefix) {
			return "", errors.New("image belongs to another session")
		}
		assetID := strings.TrimPrefix(url, prefix)
		if encoded := imageCache[assetID]; encoded != "" {
			return encoded, nil
		}
		encoded, err := sessions.ModelImageDataURL(workspace, sessionID, assetID)
		if err != nil {
			return "", fmt.Errorf("load model image: %w", err)
		}
		imageCache[assetID] = encoded
		return encoded, nil
	}
	return llm.NormalizeMessages(input, options)
}

// Reuse the debug payload image contract without copying model binaries.
func payloadImageRefs(sessionID string, cache map[string]string) map[string]string {
	if len(cache) == 0 {
		return nil
	}
	refs := make(map[string]string, len(cache))
	for asset, wire := range cache {
		refs[wire] = "/api/sessions/" + sessionID + "/media/" + asset + "?variant=model-v1"
	}
	return refs
}

func decodeModelTools(rawTools []json.RawMessage) []any {
	tools := make([]any, 0, len(rawTools))
	for _, raw := range rawTools {
		var value any
		if json.Unmarshal(raw, &value) == nil {
			tools = append(tools, value)
		}
	}
	return tools
}

func appendMessage(ctx context.Context, handle *runner.RunHandle, parent string, message any) (sessions.Entry, error) {
	return appendMessageWithID(ctx, handle, parent, newID("msg"), message)
}

func appendMessageWithID(ctx context.Context, handle *runner.RunHandle, parent, id string, message any) (sessions.Entry, error) {
	raw, err := json.Marshal(message)
	if err != nil {
		return sessions.Entry{}, err
	}
	return handle.Append(ctx, sessions.Entry{
		Kind: "message", ID: id, ParentID: parent,
		LoopName: "root", Timestamp: time.Now().UTC().Format("2006-01-02T15:04:05.000000+00:00"), Message: raw,
	})
}

func newID(prefix string) string {
	var data [16]byte
	if _, err := rand.Read(data[:]); err != nil {
		panic(err)
	}
	return prefix + ":" + hex.EncodeToString(data[:])
}

// messageText mirrors Python's message_text_for_memory: plain text of a user message.
func messageText(message any) string {
	switch value := message.(type) {
	case string:
		return value
	case []any:
		var parts []string
		for _, item := range value {
			if part, ok := item.(map[string]any); ok {
				if text := textField(part); text != "" {
					parts = append(parts, text)
				}
			}
		}
		return strings.Join(parts, "\n")
	case map[string]any:
		return textField(value)
	case nil:
		return ""
	}
	return fmt.Sprint(message)
}

func textField(part map[string]any) string {
	if text, ok := part["text"].(string); ok && text != "" {
		return text
	}
	text, _ := part["content"].(string)
	return text
}
