package loop

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/observability"
	"github.com/blade-hq/blade-agent/ba/internal/runner/plan"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
)

var errRuntimeBindingMismatch = errors.New("mismatched runtime binding")

func (r *runState) prepareRuntime() error {
	e := r.e
	sessionID := r.claim.Request.SessionID
	// These probes only skip known busy sessions. Admission still owns the checks.
	if busy, _ := sessions.HistoryBusy(e.Workspace, sessionID); busy {
		return &PreclaimError{Err: sessions.ErrHistoryBusy}
	}
	if e.Redis.Client != nil {
		if active, err := e.Redis.ActiveSessions(r.ctx, []string{sessionID}); err == nil && active[sessionID] {
			return &PreclaimError{Err: runner.ErrLeaseHeld}
		}
	}
	if r.claim.Request.Kind == "recover" || r.claim.Reclaimed {
		history, err := sessions.ReadRootHistoryAt(e.Workspace, r.claim.Request.SessionID)
		if err == nil {
			request, recoveryErr := runner.RecoveryRequest(history)
			if recoveryErr == nil && request.RunID == r.claim.Request.RunID && request.UserID == r.claim.Request.UserID {
				if r.claim.Request.Kind == "recover" {
					request.HandoffLogSeq = r.claim.Request.HandoffLogSeq
				}
				r.claim.Request = request
			}
		}
	}
	r.recovering = r.claim.Request.Kind == "recover"
	r.lookup = serverapi.Lookup{SessionID: r.claim.Request.SessionID, UserID: r.claim.Request.UserID, Resume: r.claim.Request.Kind == "resume", Recovering: r.recovering}
	if r.claim.Request.RuntimeEnv != "" {
		var err error
		r.secrets, err = serviceauth.DecryptRuntimeSecrets(e.ServiceKey, r.lookup.SessionID, r.claim.Request.RunID, r.claim.Request.RuntimeEnv)
		if err != nil {
			return &PermanentError{Err: err}
		}
	}
	r.lookup.RegistryToken = r.secrets.RegistryToken
	r.ctx = serverapi.WithRegistryToken(r.ctx, r.lookup.SessionID, r.secrets.RegistryToken)
	if r.secrets.RuntimeEnv == nil {
		r.secrets.RuntimeEnv = map[string]string{}
	}
	r.runtimeEnv = r.secrets.RuntimeEnv
	if original := r.claim.Request.Input; original != nil {
		// Approval belongs to the Go admission record. Python prepares the
		// same user message and explicit mode it has always received.
		input := *original
		input.ApprovePlan = nil
		input.RecordWorkspaceSnapshots = false
		encoded, err := json.Marshal(input)
		if err != nil {
			return &PermanentError{Err: err}
		}
		r.lookup.Input = encoded
	}
	r.stopWatchers = func() {}
	r.started = false

	return nil
}

func (r *runState) prepareSpec() (bool, error) {
	started := time.Now()
	defer func() { observability.Stage("prepare_spec", time.Since(started)) }()
	e := r.e
	var err error
	if e.Server == nil || e.Model == nil || e.NewTools == nil {
		return true, errors.New("runner dependencies are incomplete")
	}
	r.configurationStamp, err = sessions.ReadConfigurationStamp(e.Workspace, r.lookup.SessionID)
	if err != nil {
		return true, &PreclaimError{Err: err}
	}
	if !r.sessionLimitResolved {
		r.sessionLimit = e.sessionLimit(r.claim.Request.UserID)
	}
	r.resuming = r.claim.Request.Kind == "resume"
	if r.recovering {
		if source, ok := e.Server.(modelSource); ok {
			choice, err := source.ModelChoice(r.ctx, r.lookup)
			if err != nil {
				return true, &PreclaimError{Err: err}
			}
			var input runner.ChatInput
			_ = json.Unmarshal(r.lookup.Input, &input)
			input.ModelOverride = choice
			r.lookup.Input, _ = json.Marshal(input)
		}
	}
	if r.resuming {
		frozen, boundary, readErr := runner.ReadResume(e.Workspace, r.claim)
		if readErr != nil {
			return true, readErr
		}
		if boundary == nil || r.claim.Reclaimed {
			_, err = e.Redis.StartClaim(r.ctx, e.Workspace, e.RunnerID, r.sessionLimit, r.claim, nil)
			return true, err
		}
		if err = json.Unmarshal(frozen, &r.spec); err != nil {
			return true, err
		}
		r.spec.Raw = frozen
		r.spec.BranchTip = boundary.BranchTip
		if r.spec.WorkspaceRoot == "" {
			r.spec.WorkspaceRoot = r.spec.CWD
		}
		if boundary.CWD != "" {
			r.spec.CWD = boundary.CWD
		}
		if boundary.WorkspaceRoot != "" {
			r.spec.WorkspaceRoot = boundary.WorkspaceRoot
		}
		var input runner.ChatInput
		if err = json.Unmarshal(frozen, &input); err != nil {
			return true, err
		}
		input.Message, input.DisplayMessage, input.ApprovePlan = nil, nil, nil
		input.ModelOverride, input.BranchTip = r.spec.Model, r.spec.BranchTip
		var prepareInput any = input
		if _, ok := e.Server.(modelSource); ok {
			// An explicit null clears the selection inherited by a continuation.
			prepareInput = struct {
				runner.ChatInput
				ModelOverride *string `json:"model_override"`
			}{ChatInput: input}
		}
		r.lookup.Input, err = json.Marshal(prepareInput)
		if err != nil {
			return true, err
		}
		r.lookup.RuntimeEnv = r.runtimeEnv
		r.preparedAt = time.Now()
		r.prepared, err = e.Server.PrepareRun(r.ctx, r.lookup)
		fresh := r.prepared.Spec
		if err != nil {
			return true, err
		}
		if fresh.SessionID != r.spec.SessionID || fresh.UserID != r.spec.UserID {
			return true, errRuntimeBindingMismatch
		}
		r.spec.BgHostRoot, r.spec.BgContainerRoot = fresh.BgHostRoot, fresh.BgContainerRoot
		r.spec.BgWrapperPath = fresh.BgWrapperPath
		r.spec.SandboxServiceSpec = fresh.SandboxServiceSpec
		// The file service binding travels with the spec for the same reason the
		// sandbox binding does: a resumed run must keep the environment it
		// started in, and dropping it would send a lite session looking for a
		// container that was never created.
		r.spec.FileServiceSpec = fresh.FileServiceSpec
		if _, ok := e.Server.(modelSource); ok {
			r.spec.Model, r.spec.Provider = fresh.Model, fresh.Provider
		}
	} else {
		r.lookup.RuntimeEnv = r.runtimeEnv
		input := r.claim.Request.Input
		if !r.recovering && (input == nil || input.Headless == nil || !*input.Headless) {
			r.lookup.PrefixConfig, r.lookup.PrefixWorkspace = &r.configurationStamp, e.Workspace
		}
		r.preparedAt = time.Now()
		r.prepared, err = e.Server.PrepareRun(r.ctx, r.lookup)
		r.spec = r.prepared.Spec
		if err != nil {
			return true, err
		}
	}
	r.lookup.RuntimeEnv = nil
	r.lookup.PrefixConfig, r.lookup.PrefixWorkspace = nil, ""
	if r.spec.SessionID != r.lookup.SessionID || r.spec.UserID != r.lookup.UserID || len(r.spec.Raw) == 0 {
		return true, errRuntimeBindingMismatch
	}
	if r.prepared.Configs == nil && r.spec.StartReason != "manual-compaction" && r.spec.StartReason != "replay" {
		if source, ok := e.Server.(interface {
			PrepareHooks(context.Context, serverapi.Lookup) ([]json.RawMessage, error)
		}); ok {
			r.prepared.Configs, err = source.PrepareHooks(r.ctx, r.lookup)
			if err != nil {
				return true, err
			}
		}
	}
	if r.spec.ModelTools == nil {
		// Older snapshots installed the native plan tools after freezing.
		if !r.resuming || r.spec.ToolNames["plan_set"] != plan.SetTool && r.spec.ToolNames["plan_mark"] != plan.MarkTool {
			r.spec.Tools, r.spec.ToolNames = plan.InstallTools(r.spec.Tools, r.spec.ToolNames, r.spec.DisableTools)
		}
		r.spec.ModelTools, r.spec.ModelToolTokens = llm.PrepareTools(r.spec.Tools)
	}
	frozenInput := runner.ChatInput{}
	if len(r.lookup.Input) > 0 {
		if err := json.Unmarshal(r.lookup.Input, &frozenInput); err != nil {
			return true, err
		}
	}
	var originalFields map[string]json.RawMessage
	_ = json.Unmarshal(r.lookup.Input, &originalFields)
	if sources, present := originalFields["context_sources"]; present {
		frozenInput.ContextSources = r.spec.ContextSources
		if len(frozenInput.ContextSources) == 0 {
			frozenInput.ContextSources = sources
		}
	}
	frozenInput.ContextAttachments = r.spec.ContextAttachments
	frozenInput.Refs = r.spec.Refs
	frozenInput.PluginContext = r.spec.PluginContext
	frozenInput.TopicAssetRefs = r.spec.TopicAssetRefs
	frozenInput.TopicAssetNote = r.spec.TopicAssetNote
	r.lookup.Input, err = json.Marshal(frozenInput)
	if err != nil {
		return true, err
	}
	r.checkpointsEnabled = r.spec.FileCheckpointsEnabled && (r.claim.Request.Input == nil || r.claim.Request.Input.StartReason != "manual-compaction")
	r.headless, r.outputSchema = r.spec.Headless, r.spec.OutputSchema
	r.credentials, r.env, r.atoms = r.prepared.Credential, r.prepared.Env, r.prepared.Atoms
	keys := make([]string, 0, len(r.env))
	for key := range r.env {
		keys = append(keys, key)
	}
	slices.Sort(keys)
	r.lookup.EnvironmentKeys = &keys
	r.ctx = context.WithValue(r.ctx, cwdStateKey{}, NewCWDState(r.spec.CWD, r.spec.WorkspaceRoot))
	r.needsTools = r.resuming || r.claim.Request.Input == nil || r.claim.Request.Input.StartReason != "manual-compaction"

	return false, nil
}

func (r *runState) admit(runCtx context.Context) error {
	started := time.Now()
	defer func() { observability.Stage("admit", time.Since(started)) }()
	e := r.e
	var err error
	r.handle, err = e.Redis.StartClaim(runner.WithClaimSetup(r.ctx, runCtx, r.chatStartDigest()), e.Workspace, e.RunnerID, r.sessionLimit, r.claim, r.spec.Raw, func(prepareCtx context.Context, lockedEntries []sessions.Entry, writer *sessions.Writer) error {
		versionStarted := time.Now()
		err := writer.ValidatePreparedHistory(e.Workspace, r.prepared.HistoryVersion)
		observability.Stage("admission_validate_version", time.Since(versionStarted))
		if err != nil {
			return &PreclaimError{Err: err}
		}
		if !r.resuming {
			stamp, readErr := sessions.ReadConfigurationStamp(e.Workspace, r.lookup.SessionID)
			if readErr != nil {
				return &PreclaimError{Err: readErr}
			}
			if stamp != r.configurationStamp {
				return &PreclaimError{Err: errPreparationConfigChanged}
			}
		}
		if r.claim.Request.Input != nil && r.claim.Request.Input.BranchTip != "" && !slices.ContainsFunc(lockedEntries, func(entry sessions.Entry) bool { return entry.ID == r.claim.Request.Input.BranchTip }) {
			if e.draining.Load() {
				return errDraining
			}
			return nil
		}
		// With no journal, a newly created session and one deleted between
		// PrepareRun and this claim both have the same history fingerprint.
		if r.spec.Subagent || len(lockedEntries) == 0 || r.prepared.HistoryVersion == "" {
			lookup := r.lookup
			if input := r.claim.Request.Input; r.spec.Subagent && !r.resuming && input != nil {
				lookup.SubagentRequestID = input.ClientRequestID
			}
			if err := e.Server.ValidateSession(prepareCtx, lookup); err != nil {
				return err
			}
		}
		if r.needsTools {
			var openErr error
			r.tool, openErr = e.NewTools(prepareCtx, r.spec, r.credentials, r.env)
			if openErr != nil {
				return &PreclaimError{Err: openErr}
			}
		}
		if e.draining.Load() {
			return errDraining
		}
		return nil
	})
	if err != nil || r.handle == nil {
		return err
	}
	historyStarted := time.Now()
	defer func() { observability.Stage("admission_prepare_history", time.Since(historyStarted)) }()
	r.started = true
	// Keep the same mutable CWD used by NewTools, but release the preparation deadline.
	r.ctx = context.WithValue(r.handle.Context(), cwdStateKey{}, CWDStateFromContext(r.ctx))
	r.handle.PrepareInput = r.prepareInput
	r.handle.InputContext = r.applicationContext
	r.history, err = r.handle.MetadataHistory()
	if err != nil {
		return err
	}
	explicitTip := r.claim.Request.Input != nil && r.claim.Request.Input.BranchTip != ""
	if !r.resuming && !explicitTip {
		r.spec.BranchTip = r.history.ActiveBranch
	}
	if r.spec.BranchTip != "" && !slices.ContainsFunc(r.history.Entries, func(entry sessions.Entry) bool {
		return entry.ID == r.spec.BranchTip
	}) {
		return fmt.Errorf("run branch tip %q no longer exists", r.spec.BranchTip)
	}
	if !r.resuming && !r.recovering {
		input := r.claim.Request.Input
		if input == nil || input.ApprovePlan == nil {
			changed, transitionErr := applyStartTransition(r.ctx, r.handle, e.Server, &r.lookup, &r.spec, r.history)
			if transitionErr != nil {
				return transitionErr
			}
			if changed {
				r.history, err = r.handle.MetadataHistory()
				if err != nil {
					return err
				}
			}
		}
		if input != nil && len(input.Message) > 0 && string(input.Message) != "null" {
			r.snapshotFiles(r.spec.BranchTip)
		}
	}
	r.atoms = mergeContextAtoms(applicationContextBaselines(r.history), r.atoms)
	// Fetch dynamic application values only after this run owns the session.
	// These replace frozen history contributions by their standard stable IDs.
	if _, err := r.applicationContext(r.ctx, r.applicationContextInput()); err != nil {
		return err
	}
	r.ctx = withEvidenceCounter(r.ctx, r.history.Entries)
	identity := llm.CallIdentity{SessionID: r.lookup.SessionID, UserID: r.lookup.UserID,
		RunID: r.claim.Request.RunID, RequestID: r.spec.ClientRequestID, LoopName: "root", CallRole: "main", Source: "ui"}
	if r.spec.Headless {
		identity.Source = "sdk"
	}
	r.ctx = llm.WithCallIdentity(r.ctx, identity)
	if received, err := time.Parse(time.RFC3339Nano, r.spec.ReceivedAt); err == nil {
		r.ctx = llm.WithDeliveryStart(r.ctx, received)
	}

	return nil
}
