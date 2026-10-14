package loop

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"sync"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
)

func (r *runState) prepareRuntime() error {
	e := r.e
	r.lookup = serverapi.Lookup{SessionID: r.claim.Request.SessionID, UserID: r.claim.Request.UserID, Resume: r.claim.Request.Kind == "resume"}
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
	if r.claim.Request.Input != nil {
		encoded, err := json.Marshal(r.claim.Request.Input)
		if err != nil {
			return &PermanentError{Err: err}
		}
		r.lookup.Input = encoded
	}
	r.stopRenew = func() {}
	r.started = false

	return nil
}

func (r *runState) prepareSpec() (bool, error) {
	e := r.e
	var err error
	if e.Server == nil || e.Model == nil || e.NewTools == nil {
		return true, errors.New("runner dependencies are incomplete")
	}
	r.configurationStamp, err = sessions.ReadConfigurationStamp(e.Workspace, r.lookup.SessionID)
	if err != nil {
		return true, &PreclaimError{Err: err}
	}
	r.resuming = r.claim.Request.Kind == "resume"
	if r.resuming {
		frozen, boundary, readErr := runner.ReadResume(e.Workspace, r.claim)
		if readErr != nil {
			return true, readErr
		}
		if boundary == nil || r.claim.Reclaimed {
			// Duplicates and lost claimants still use the locked P4 decision table.
			_, err = e.Redis.StartClaim(r.ctx, e.Workspace, e.RunnerID, e.UserLimit, r.claim, nil)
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
		// Keep all input options from this run, including channel identity and
		// continuation reason. The original message is already in history.
		var input runner.ChatInput
		if err = json.Unmarshal(frozen, &input); err != nil {
			return true, err
		}
		input.Message, input.DisplayMessage = nil, nil
		input.ModelOverride, input.BranchTip = r.spec.Model, r.spec.BranchTip
		r.lookup.Input, err = json.Marshal(input)
		if err != nil {
			return true, err
		}
		r.lookup.RuntimeEnv = r.runtimeEnv
		r.prepared, err = e.Server.PrepareRun(r.ctx, r.lookup)
		fresh := r.prepared.Spec
		if err != nil {
			return true, err
		}
		if fresh.SessionID != r.spec.SessionID || fresh.UserID != r.spec.UserID || fresh.RuntimeType != r.spec.RuntimeType {
			return true, errors.New("mismatched runtime binding")
		}
		r.spec.BgHostRoot, r.spec.BgContainerRoot = fresh.BgHostRoot, fresh.BgContainerRoot
		r.spec.BgWrapperPath = fresh.BgWrapperPath
		r.spec.SandboxAddress, r.spec.ContainerID, r.spec.DaemonID = fresh.SandboxAddress, fresh.ContainerID, fresh.DaemonID
		r.spec.SandboxServiceSpec = fresh.SandboxServiceSpec
	} else {
		r.lookup.RuntimeEnv = r.runtimeEnv
		r.prepared, err = e.Server.PrepareRun(r.ctx, r.lookup)
		r.spec = r.prepared.Spec
		if err != nil {
			return true, err
		}
	}
	r.lookup.RuntimeEnv = nil // Only the preparation request needs the decrypted environment.
	if r.spec.SessionID != r.lookup.SessionID || r.spec.UserID != r.lookup.UserID || len(r.spec.Raw) == 0 {
		return true, errors.New("server returned a mismatched or empty run spec")
	}
	// PrepareRun has authorized and frozen this message's asset selection.
	// Every later Context load, including post-compaction rehydration, must
	// use that snapshot instead of resolving the original references again.
	// Keep claim.Request.Input unchanged: it owns display/new-message scope.
	frozenInput := runner.ChatInput{}
	if len(r.lookup.Input) > 0 {
		if err := json.Unmarshal(r.lookup.Input, &frozenInput); err != nil {
			return true, err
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
	// Context queries need the keys of this run, not another worker's environment cache.
	keys := make([]string, 0, len(r.env))
	for key := range r.env {
		keys = append(keys, key)
	}
	slices.Sort(keys)
	r.lookup.EnvironmentKeys = &keys
	// Prepare execution before ownership: a temporary outage must leave the
	// delivery pending, with no run_end or acknowledgement.
	r.ctx = context.WithValue(r.ctx, planLockKey{}, new(sync.Mutex))
	r.ctx = context.WithValue(r.ctx, cwdStateKey{}, NewCWDState(r.spec.CWD, r.spec.WorkspaceRoot))
	r.needsTools = r.resuming || r.claim.Request.Input == nil || r.claim.Request.Input.StartReason != "manual-compaction"

	return false, nil
}

func (r *runState) admit() error {
	e := r.e
	var err error
	// Only ciphertext is transported; runtimeEnv and refreshed credentials stay in memory.
	r.handle, err = e.Redis.StartClaim(r.ctx, e.Workspace, e.RunnerID, e.UserLimit, r.claim, r.spec.Raw, func(prepareCtx context.Context, lockedEntries []sessions.Entry) error {
		if !r.resuming {
			stamp, readErr := sessions.ReadConfigurationStamp(e.Workspace, r.lookup.SessionID)
			if readErr != nil {
				return &PreclaimError{Err: readErr}
			}
			if stamp != r.configurationStamp {
				return &PreclaimError{Err: errors.New("session configuration changed during preparation")}
			}
		}
		if r.claim.Request.Input != nil && r.claim.Request.Input.BranchTip != "" && !slices.ContainsFunc(lockedEntries, func(entry sessions.Entry) bool { return entry.ID == r.claim.Request.Input.BranchTip }) {
			// Preserve R2's visible invalid-branch run_start/run_end pair, but
			// do not prepare execution for a tip already removed by Drain.
			if e.draining.Load() {
				return errDraining
			}
			return nil
		}
		fresh, bindingErr := e.Server.GetExecutionBinding(prepareCtx, r.lookup)
		if bindingErr != nil {
			return bindingErr
		}
		if fresh.RuntimeType != r.spec.RuntimeType {
			return errors.New("mismatched runtime binding")
		}
		// Tool environment was prepared for this exact sandbox before claim.
		// A replacement needs a new preparation attempt before opening tools.
		if r.spec.RuntimeType == "sandbox" && fresh.ContainerID != r.spec.ContainerID {
			return &PreclaimError{Err: errors.New("prepared sandbox binding changed")}
		}
		r.spec.SandboxAddress, r.spec.ContainerID, r.spec.DaemonID = fresh.SandboxAddress, fresh.ContainerID, fresh.DaemonID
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
		if !r.resuming && r.claim.Request.NotificationID != "" {
			r.snapshotFiles(sessions.HistoryFromEntries(lockedEntries).ActiveBranch)
		}
		return nil
	})
	if err != nil || r.handle == nil {
		return err
	}
	r.started = true
	r.handle.PrepareInput = r.prepareInput
	r.history, err = r.handle.History()
	if err != nil {
		return err
	}
	explicitTip := r.claim.Request.Input != nil && r.claim.Request.Input.BranchTip != ""
	if r.claim.Request.NotificationID != "" || (!r.resuming && !explicitTip) {
		// PrepareRun froze the tip before StartClaim drained queued writes or
		// appended a background completion. Without an explicit tip from the
		// caller, the freshly read log tip is the active branch for every path.
		r.spec.BranchTip = r.history.ActiveBranch
	}
	// Selection and validity are separate: a caller may select an existing
	// inactive branch, but no path may append to a tip removed by the drain.
	if r.spec.BranchTip != "" && !slices.ContainsFunc(r.history.Entries, func(entry sessions.Entry) bool {
		return entry.ID == r.spec.BranchTip
	}) {
		return fmt.Errorf("run branch tip %q no longer exists", r.spec.BranchTip)
	}
	if !r.resuming {
		if err := applyStartTransition(r.ctx, r.handle, e.Server, &r.lookup, &r.spec); err != nil {
			return err
		}
		r.history, err = r.handle.History()
		if err != nil {
			return err
		}
		if r.claim.Request.NotificationID == "" && r.claim.Request.Input != nil && len(r.claim.Request.Input.Message) > 0 && string(r.claim.Request.Input.Message) != "null" {
			r.snapshotFiles(r.spec.BranchTip)
		}
	}
	r.ctx = withEvidenceCounter(r.ctx, r.history.Entries)
	identity := llm.CallIdentity{SessionID: r.lookup.SessionID, UserID: r.lookup.UserID,
		RunID: r.claim.Request.RunID, LoopName: "root", CallRole: "main", Source: "ui"}
	if r.spec.Headless {
		identity.Source = "sdk"
	}
	r.ctx = llm.WithCallIdentity(r.ctx, identity)

	return nil
}
