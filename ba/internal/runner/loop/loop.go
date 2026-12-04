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
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/hooks"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/observability"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type Server interface {
	SnapshotSkillFiles(context.Context, serverapi.Lookup, *string) error
	PrepareRun(context.Context, serverapi.Lookup) (serverapi.PreparedRun, error)
	ValidateSession(context.Context, serverapi.Lookup) error
	GetCredential(context.Context, serverapi.Lookup) (serverapi.Credential, error)
	CommitWorkspaceChange(context.Context, serverapi.Lookup, string) error
}

type Model interface {
	Complete(context.Context, llm.Request, func(llm.DeltaEvent)) (llm.Message, error)
}

type ToolResult struct {
	ProgramValue json.RawMessage
	Evidence     []sessionmcp.Evidence
	// CompletedEvidence belongs to successful nested calls, even if the enclosing tool fails or stops.
	CompletedEvidence  []sessionmcp.Evidence
	PluginPresentation *sessionmcp.Presentation
	Output             string
	IsError            bool
	Metadata           map[string]any
	ExtraContent       []any
	Truncated          bool
	AppendRecords      []sessions.Entry
	Interrupted        bool
	// ResultUnknown preserves uncertain side effects without marking the run as interrupted.
	ResultUnknown bool
	// Canceled confirms that execution stopped and Output retains its audit.
	// Interrupted instead means that execution state could not be confirmed.
	Canceled bool
	Pause    map[string]any
	Terminal map[string]any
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

type hookConfigKey struct{}

func pausedOutcome(pause map[string]any) sessions.RunOutcome {
	data, _ := json.Marshal(pause)
	return sessions.RunOutcome{Status: "waiting_for_input", FinishReason: "ask_user", PauseToolData: data}
}

func callTool(ctx context.Context, tool Tool, hookRunner *hooks.Runner, sessionID, loopName, name, callID string, args map[string]any, intentOnly bool) (ToolResult, map[string]any) {
	return callWithHooks(ctx, hookRunner, sessionID, name, args, func(args map[string]any) ToolResult {
		if intentOnly {
			business := make(map[string]any, len(args))
			for key, value := range args {
				if key != "description" {
					business[key] = value
				}
			}
			args = business
		}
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
	if before.Canceled || ctx.Err() != nil {
		return ToolResult{Canceled: true, IsError: true, Output: "已停止"}, args
	}
	if before.Err != nil {
		return ToolResult{IsError: true, Output: before.Err.Error()}, args
	}
	result = run(args)
	if ctx.Err() != nil && !result.Interrupted && !result.Canceled && !result.ResultUnknown {
		return ToolResult{Output: "已停止", IsError: true, CompletedEvidence: result.CompletedEvidence}, args
	}
	if ctx.Err() == nil {
		after := hookRunner.Run(ctx, hooks.Event{Name: "PostToolUse", SessionID: sessionID, ToolName: name, ToolInput: args, ToolResult: result.Output})
		if after.Err != nil {
			result.ExtraContent = append(result.ExtraContent, map[string]any{"type": "text", "text": after.Err.Error()})
			result.IsError = true
		} else if after.Decision == "deny" {
			result = ToolResult{Output: after.Reason, IsError: true, Interrupted: result.Interrupted, ResultUnknown: result.ResultUnknown, CompletedEvidence: result.CompletedEvidence}
		} else if after.ToolResult != nil {
			result.Output = *after.ToolResult
		}
	}
	return result, args
}

var errWorkspaceCommit = errors.New("workspace change confirmation failed")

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
	Redis     runner.Redis
	Server    Server
	Model     Model
	NewTools  ToolFactory
	Workspace string
	RunnerID  string
	UserLimit int
	Replay    *serverapi.Client
	// UserLimitFor overrides UserLimit per user. It returns zero when the user has
	// no configured limit, in which case UserLimit stays in effect. A read failure
	// is reported as zero so admission degrades to the start-up value instead of
	// blocking runs.
	UserLimitFor  func(userID string) int
	ToolStopGrace time.Duration
	Logger        *slog.Logger
	Tracing       *observability.Tracing
	ServiceKey    []byte
	draining      atomic.Bool
}

// sessionLimit resolves the concurrent-session limit for one user once, before
// the lease is claimed. Callers keep the result for later renewals so that a
// configuration change cannot revoke admission from a run that already started.
func (e *Engine) sessionLimit(userID string) int {
	limit, _ := e.resolveSessionLimit(userID)
	return limit
}

func (e *Engine) resolveSessionLimit(userID string) (limit int, certain bool) {
	if e.UserLimitFor == nil {
		return e.UserLimit, true
	}
	if limit := e.UserLimitFor(userID); limit > 0 {
		return limit, true
	}
	return e.UserLimit, false
}

// PreclaimError leaves the Redis delivery pending without taking ownership.
// The same consumer may retry once its server or capacity is available.
type PreclaimError struct {
	Err        error
	RetryUntil time.Time
}

var errDraining = errors.New("runner is draining")
var errPreparationConfigChanged = errors.New("session configuration changed during preparation")

func normalPreparationWait(err error) bool {
	return errors.Is(err, runner.ErrLeaseLost) || errors.Is(err, runner.ErrAdmissionAck) || errors.Is(err, sessions.ErrHistoryBusy) || errors.Is(err, runner.ErrLeaseHeld) ||
		errors.Is(err, runner.ErrUserLimit) || errors.Is(err, sessions.ErrHistoryChanged) ||
		errors.Is(err, errPreparationConfigChanged) || errors.Is(err, errDraining) ||
		serverapi.IsHistoryChangedError(err)
}

func permanentPreparationStatus(err error) bool {
	var status *serverapi.StatusError
	return errors.As(err, &status) && status.Code >= 400 && status.Code < 500
}

type PermanentError struct{ Err error }

func (e *PermanentError) Error() string { return e.Err.Error() }
func (e *PermanentError) Unwrap() error { return e.Err }

func (e *PreclaimError) Error() string { return e.Err.Error() }
func (e *PreclaimError) Unwrap() error { return e.Err }

func (e *Engine) Run(ctx context.Context, claim runner.PendingRun) (runErr error) {
	// Old releases queued background wakeups as special runs. The durable
	// notification scan now owns these completions, including after upgrade.
	if claim.Request.NotificationID != "" || strings.HasPrefix(claim.Request.RunID, "bg:") {
		if err := e.Redis.AckRun(ctx, claim.ID); err != nil {
			return &PreclaimError{Err: err}
		}
		return nil
	}
	if claim.Request.Input != nil && claim.Request.Input.StartReason == "replay" {
		return e.runReplay(ctx, claim)
	}
	r := &runState{e: e, ctx: ctx, claim: claim}
	r.runStatus = "interrupted"
	var finishTrace func(map[string]any)
	r.ctx, finishTrace = e.Tracing.Start(r.ctx, "chat.start", "chat.end", r.claim.Request.SessionID, r.claim.Request.RunID, nil)
	defer func() { finishTrace(map[string]any{"status": r.runStatus}) }()
	if finished, err := r.finishControlRecovery(); finished || err != nil {
		return err
	}
	if err := r.prepareRuntime(); err != nil {
		return err
	}
	runCtx := r.ctx
	if e.Redis.Client != nil && claim.ID != "" {
		probeLimit := 0
		if r.claim.CanProbeUserLimit() {
			limit, certain := e.resolveSessionLimit(r.claim.Request.UserID)
			r.sessionLimit, r.sessionLimitResolved = limit, true
			if certain {
				probeLimit = limit
			}
		}
		timeout, settled, err := e.Redis.BeginPreparationWithLimit(runCtx, e.Workspace, r.claim, probeLimit)
		if errors.Is(err, runner.ErrPreparationBudget) || errors.Is(err, runner.ErrPreparationHistory) {
			return &PermanentError{Err: err}
		}
		if err != nil {
			return &PreclaimError{Err: err}
		}
		if settled {
			return nil
		}
		prepareCtx, cancel := context.WithTimeout(runCtx, timeout)
		r.ctx = prepareCtx
		defer cancel()
		defer func() {
			if r.started || runErr == nil {
				return
			}
			wait := normalPreparationWait(runErr) || runCtx.Err() != nil
			var permanent *PermanentError
			if !wait && (errors.As(runErr, &permanent) || permanentPreparationStatus(runErr)) {
				runErr = &PermanentError{Err: runErr}
				return
			}
			accountCtx, stop := context.WithTimeout(context.WithoutCancel(runCtx), 5*time.Second)
			defer stop()
			deadline, exhausted, err := e.Redis.FinishPreparationAttempt(accountCtx, claim.Request.RunID, wait)
			if err != nil {
				runErr = &PreclaimError{Err: errors.Join(runErr, err)}
				return
			}
			if !wait && exhausted {
				runErr = &PermanentError{Err: errors.Join(runner.ErrPreparationBudget, runErr)}
			} else if !deadline.IsZero() {
				runErr = &PreclaimError{Err: runErr, RetryUntil: deadline}
			} else if runCtx.Err() != nil {
				runErr = runCtx.Err()
			}
		}()
	}
	// Register resource cleanup before the finalizer so owned tool results are persisted first.
	defer func() {
		if r.cancelWork != nil {
			r.cancelWork()
		}
		r.joinTools()
		r.closeEnvironment()
	}()
	defer func() {
		defer func() { r.stopWatchers() }()
		if recovered := recover(); recovered != nil {
			runErr = fmt.Errorf("run panic: %v", recovered)
		}
		if runErr != nil && r.handle != nil && !r.started {
			_ = r.handle.Close(context.Background())
			r.handle = nil
		}
		if runErr != nil && r.handle != nil {
			endCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			reason := "runner_error"
			if r.runStatus == "failed" && r.modelFailed {
				reason = "model_error"
			}
			outcome := sessions.RunOutcome{Status: r.runStatus, FinishReason: reason, Error: llm.SafeProviderErrorMessage(runErr)}
			outcome.CompactionRun = r.claim.Request.Input != nil && r.claim.Request.Input.StartReason == "manual-compaction"
			if r.headless {
				outcome.Status = "failed"
				outcome.StructuredResult = headlessExceptionResult(runErr, r.outputSchema)
				r.runStatus = "failed"
			}
			if endErr := r.endOwned(endCtx, r.handle, outcome); endErr != nil {
				runErr = errors.Join(runErr, endErr)
			}
		}
		var pending *PreclaimError
		if runErr != nil && !r.started && !errors.As(runErr, &pending) {
			if !retryablePreclaim(runErr) {
				runErr = &PermanentError{Err: runErr}
			} else {
				runErr = &PreclaimError{Err: runErr}
			}
		}
	}()
	if finished, err := r.prepareSpec(); finished || err != nil {
		if serverapi.IsSandboxCapacityError(err) {
			if reportErr := e.reportPreparation(r.ctx, r.claim, sessions.SandboxCapacityCode); reportErr != nil {
				return errors.Join(err, reportErr)
			}
		}
		return err
	}
	if err := r.admit(runCtx); err != nil || r.handle == nil {
		return err
	}
	if e.Replay != nil && r.claim.Request.Input != nil && r.claim.Request.Input.StartReason == "replay-fallback" {
		if err := e.updateReplayState(r.ctx, r.lookup, map[string]any{"status": "autonomous", "ended_at": time.Now().UTC()}); err != nil {
			return err
		}
	}
	r.startWatchers()
	runStarted := time.Now()
	observability.RunStart(r.spec.Headless, r.resuming || r.recovering)
	defer func() {
		status := r.runStatus
		if runErr != nil && r.headless {
			status = "failed"
		}
		observability.RunEnd(status, time.Since(runStarted))
	}()
	if finished, err := r.runManualCompaction(); finished || err != nil {
		return err
	}
	if finished, err := r.recoverRun(); finished || err != nil {
		return err
	}
	if finished, err := r.resumeOrPause(); finished || err != nil {
		return err
	}
	if finished, err := r.writeTurnInput(); finished || err != nil {
		return err
	}
	if input := r.claim.Request.Input; input != nil && input.StartReason == "ask-user-resume" {
		if staging, ok := e.Server.(interface {
			StageSteers(context.Context, serverapi.Lookup, string) error
		}); ok {
			if err := staging.StageSteers(r.workCtx, r.lookup, r.claim.Request.RunID); err != nil && e.Logger != nil {
				e.Logger.Warn("queued steer delivery deferred", "session_id", r.lookup.SessionID, "error", err)
			}
		}
	}
	r.captureReplayFiles(false, "")

	r.prepareSteps()
	if r.pendingTerminal != nil {
		return r.finishTerminal(r.pendingTerminal)
	}
	if r.recoveredAnswer() {
		return r.finishAndCompact(sessions.RunOutcome{Status: "completed", FinishReason: "completed"})
	}
	for index := r.firstIndex; index < r.maxTurns; index++ {
		if finished, err := r.runStep(index); finished || err != nil {
			return err
		}
	}
	return r.finishMaxTurns()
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
		message = "执行失败，原因未知。"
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
	if errors.As(err, &status) && status != nil {
		return serverapi.IsHistoryChangedError(err) || status.Code >= 500 || status.Code == 429
	}
	var network net.Error
	var request *url.Error
	return errors.Is(err, runner.ErrLeaseLost) || errors.Is(err, runner.ErrAdmissionAck) || errors.Is(err, errPreparationConfigChanged) || errors.Is(err, errDraining) || errors.Is(err, runner.ErrUserLimit) || errors.Is(err, runner.ErrLeaseHeld) || errors.Is(err, context.DeadlineExceeded) ||
		errors.Is(err, sessions.ErrHistoryBusy) || errors.Is(err, sessions.ErrHistoryChanged) ||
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

func modelMessage(message map[string]any) map[string]any {
	message = sessions.RuntimeMessage(message)
	result := make(map[string]any)
	for _, key := range []string{"role", "content", "tool_calls", "tool_call_id", "name", "_reasoning", "_reasoning_details", "reasoning_details", "_tool_pending"} {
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
	return result
}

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

func appendMessage(ctx context.Context, handle *runner.RunHandle, parent string, message any) (sessions.Entry, error) {
	return appendMessageWithID(ctx, handle, parent, newID("msg"), message)
}

func appendMessageWithID(ctx context.Context, handle *runner.RunHandle, parent, id string, message any) (sessions.Entry, error) {
	raw, err := json.Marshal(message)
	if err != nil {
		return sessions.Entry{}, err
	}
	entry := sessions.Entry{
		Kind: "message", ID: id, ParentID: parent,
		LoopName: "root", Timestamp: time.Now().UTC().Format("2006-01-02T15:04:05.000000+00:00"), Message: raw,
	}
	if msg, ok := message.(map[string]any); ok && msg["role"] == "assistant" && msg["tool_calls"] != nil {
		if requestID := llm.CallIdentityFromContext(ctx).RequestID; requestID != "" {
			encoded, _ := json.Marshal(requestID)
			entry.Extra = map[string]json.RawMessage{"input_request_id": encoded}
		}
	}
	return handle.Append(ctx, entry)
}

func newID(prefix string) string {
	var data [16]byte
	if _, err := rand.Read(data[:]); err != nil {
		panic(err)
	}
	return prefix + ":" + hex.EncodeToString(data[:])
}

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
