package loop

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"sync/atomic"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/compaction"
	contextprojection "github.com/blade-hq/blade-agent/ba/internal/runner/context"
	"github.com/blade-hq/blade-agent/ba/internal/runner/hooks"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
)

type steerNotice struct {
	id string
	at time.Time
}

type runState struct {
	recovering                    bool
	modelFailed                   bool
	activeTools                   map[*scheduledTool]bool
	steers                        chan steerNotice
	consumedSteers                map[string]bool
	steerDeadline                 time.Time
	pendingPause, pendingTerminal map[string]any
	pendingTools                  []*scheduledTool
	toolWake                      chan struct{}

	model              *liveModel
	preparedAt         time.Time
	configurationStamp sessions.ConfigurationStamp
	prepared           serverapi.PreparedRun

	e                                                                              *Engine
	claim                                                                          runner.PendingRun
	ctx, workCtx, watchCtx                                                         context.Context
	cancelWork, cancelWatch                                                        context.CancelFunc
	lookup                                                                         serverapi.Lookup
	secrets                                                                        serviceauth.RuntimeSecrets
	runtimeEnv                                                                     map[string]string
	spec                                                                           serverapi.RunSpec
	credentials                                                                    serverapi.Credential
	env                                                                            map[string]string
	resuming, headless, checkpointsEnabled, needsTools, started, childContinuation bool
	outputSchema                                                                   json.RawMessage
	handle, activeHandle                                                           *runner.RunHandle
	tool                                                                           Tool
	runStatus                                                                      string
	observedStop                                                                   *runner.PendingCommand
	stopRequested, compacting                                                      atomic.Bool
	watchDone                                                                      chan struct{}
	stopWatchers                                                                   func()
	history                                                                        sessions.History
	branchTip                                                                      string
	messages                                                                       []any
	atoms                                                                          []serverapi.Atom
	chatInput                                                                      *runner.ChatInput
	hookRunner                                                                     *hooks.Runner
	prompt, lastOutput, lastTurnID                                                 string
	maxTurns, firstIndex, noToolRetries, sessionLimit                              int
	sessionLimitResolved                                                           bool
	compactedThisRun                                                               bool
	planChanged                                                                    bool
	toolCallLog                                                                    []string
	imageCache                                                                     map[string]string
}

func (r *runState) snapshotFiles(tip string) {
	e := r.e

	if !r.checkpointsEnabled || errors.Is(context.Cause(r.ctx), runner.ErrLeaseLost) {
		return
	}
	var key *string
	if tip != "" {
		key = &tip
	}
	if err := e.Server.SnapshotSkillFiles(r.ctx, r.lookup, key); err != nil && e.Logger != nil {
		e.Logger.Warn("skill file snapshot failed", "session_id", r.lookup.SessionID, "error_type", fmt.Sprintf("%T", err))
	}
}

func (r *runState) snapshotCurrent(owned *runner.RunHandle) {

	if !r.checkpointsEnabled || owned == nil {
		return
	}
	entries, err := owned.Entries()
	if err == nil {
		r.snapshotFiles(sessions.HistoryFromEntries(entries).ActiveBranch)
	}
}

func (r *runState) runCancelled() bool {
	return r.stopRequested.Load() || r.ctx.Err() != nil
}

func (r *runState) afterSnapshotOutcome(outcome sessions.RunOutcome) sessions.RunOutcome {

	if errors.Is(context.Cause(r.ctx), runner.ErrLeaseLost) {
		outcome.Status, outcome.FinishReason, outcome.Error = "interrupted", "lease_lost", ""
		outcome.StructuredResult, outcome.PauseToolData = nil, nil
	} else if r.runCancelled() && !outcome.CompactionRun {
		outcome.Status, outcome.FinishReason, outcome.Error = "interrupted", "user_stop", ""
		outcome.StructuredResult, outcome.PauseToolData = nil, nil
	}
	if outcome.Status != "failed" {
		outcome.PreLLMRejected = false
	}
	return outcome
}

func (r *runState) endOwned(endCtx context.Context, owned *runner.RunHandle, outcome sessions.RunOutcome) error {
	var toolErr error
	if len(r.activeTools) > 0 {
		toolErr = r.closeTools(endCtx, owned)
	}

	r.snapshotCurrent(owned)
	if state := CWDStateFromContext(r.ctx); state != nil {
		cwd := state.Get()
		outcome.WorkspaceCWD = &cwd
	}
	r.stopWatchers()
	outcome = r.afterSnapshotOutcome(outcome)
	var stopErr error
	if r.observedStop != nil {
		stopErr = owned.RecordObservedStop(endCtx, *r.observedStop)
	}
	err := owned.EndWithOutcome(endCtx, outcome)
	if err == nil {
		r.runStatus = outcome.Status
	}
	return errors.Join(toolErr, stopErr, err)
}

func (r *runState) compact(tip, trigger string) (string, error) {
	return r.compactWithPolicy(tip, trigger, false)
}

func (r *runState) compactWithPolicy(tip, trigger string, idle bool) (string, error) {
	e := r.e

	r.compacting.Store(true)
	defer r.compacting.Store(false)
	spec, credential, err := r.compactionConfig()
	if err != nil {
		return "", err
	}
	if input := r.claim.Request.Input; input != nil && input.StartReason == "manual-compaction" {
		spec.StartReason = input.StartReason
	}
	build := r.compactionRequestBuilder(spec, credential)
	if idle {
		return compaction.RunIdle(r.workCtx, e.Workspace, r.lookup.SessionID, tip,
			spec, credential, modelForContext(r.workCtx, e.Model), r.handle, e.Redis, build)
	}
	return compaction.Run(r.workCtx, e.Workspace, r.lookup.SessionID, tip,
		trigger, spec, credential, modelForContext(r.workCtx, e.Model), r.handle, e.Redis, build)
}

func (r *runState) compactionRequestBuilder(spec serverapi.RunSpec, credential serverapi.Credential) compaction.RequestBuilder {
	// Manual and idle maintenance can run before turn input initializes the cache.
	if r.imageCache == nil {
		r.imageCache = map[string]string{}
	}
	deprecated := deprecatedHistoryIDs(r.history.ActiveBranchEntries())
	tools, toolTokens := spec.ModelTools, spec.ModelToolTokens
	if tools == nil {
		tools, toolTokens = llm.PrepareTools(spec.Tools)
	}
	prompt := r.prompt
	if prompt == "" {
		prompt = spec.SystemPrompt
	}
	return func(entries []sessions.Entry) (llm.Request, error) {
		messages := repairToolSequences(entriesToMessages(sessions.FilterModelImages(entries), false, deprecated))
		messages, err := prepareConversation(prompt, messages, spec.Provider, credential.LLMAPIBase, r.e.Workspace, r.lookup.SessionID, r.imageCache)
		return spec.Provider.Request(llm.Request{Messages: messages, Tools: tools, ToolTokens: toolTokens, ExtraBody: credential.LLMExtraBody}), err
	}
}

func (r *runState) compactionConfig() (serverapi.RunSpec, serverapi.Credential, error) {
	return r.model.runConfig(r.workCtx, r.spec, r.credentials)
}

func (r *runState) drainInputs() (int, bool, error) {
	e := r.e

	previousTip := r.branchTip
	entries, stopped, err := r.handle.DrainRunCommands(r.ctx, r.claim.Request.RunID, r.branchTip, false)
	for _, entry := range entries {
		var commandID string
		_ = json.Unmarshal(entry.Extra["command_id"], &commandID)
		if commandID != "" {
			if r.consumedSteers == nil {
				r.consumedSteers = map[string]bool{}
			}
			r.consumedSteers[commandID] = true
			r.rememberSupplementAttachments(entry)
			r.adoptInputIdentity(entry)
		}
		r.branchTip = entry.ID
		if projected, ok := entryModelMessage(entry); ok {
			r.messages = append(r.messages, projected)
		}
	}
	if len(entries) > 0 && !stopped {
		r.captureReplayFiles(false, previousTip)
	}
	if err != nil {
		var networkErr net.Error
		var urlErr *url.Error
		if !errors.As(err, &networkErr) && !errors.As(err, &urlErr) &&
			!errors.Is(err, context.DeadlineExceeded) {
			return len(entries), stopped, err
		}
		if e.Logger != nil {
			e.Logger.Warn("command stream unavailable", "session_id", r.lookup.SessionID, "error_type", fmt.Sprintf("%T", err))
		}
		return len(entries), r.workCtx.Err() != nil, nil
	}
	return len(entries), stopped || r.workCtx.Err() != nil, nil
}

func (r *runState) adoptInputIdentity(entry sessions.Entry) {
	var requestID string
	if json.Unmarshal(entry.Extra["client_request_id"], &requestID) != nil || requestID == "" {
		return
	}
	identity := llm.CallIdentityFromContext(r.workCtx)
	identity.RequestID = requestID
	// Running tools retain their captured context, including their original input.
	r.workCtx = llm.WithCallIdentity(r.workCtx, identity)
}

func (r *runState) rememberSupplementAttachments(entry sessions.Entry) {
	for _, atom := range serverapi.ApplicationAttachmentAtoms(entry.Message) {
		replaced := false
		for i := range r.atoms {
			if r.atoms[i].Name == atom.Name {
				r.atoms[i] = atom
				replaced = true
				break
			}
		}
		if !replaced {
			r.atoms = append(r.atoms, atom)
		}
	}
}

func (r *runState) rehydrateAfterCompaction(compactTip string) error {
	r.branchTip = compactTip
	r.refreshSubagentRoster()
	fresh, err := r.handle.History()
	if err != nil {
		return err
	}
	rehydrated, err := contextprojection.Project(r.atomsWithPlan(fresh), fresh)
	if err != nil {
		return err
	}
	for _, record := range rehydrated {
		record.ParentID = r.branchTip
		written, err := r.handle.Append(r.ctx, record)
		if err != nil {
			return err
		}
		r.branchTip = written.ID
		fresh.Entries = append(fresh.Entries, written)
		fresh.ActiveBranch = written.ID
	}
	r.messages, err = r.readModelHistory(fresh)
	if err != nil {
		return err
	}
	r.planChanged = false
	return nil
}

func (r *runState) readModelHistory(history sessions.History) ([]any, error) {
	if !r.spec.Subagent && !r.childContinuation {
		window, tip, err := r.handle.ReadModelWindow(r.ctx)
		if err != nil {
			return nil, err
		}
		if tip == history.ActiveBranch {
			return modelHistory(window), nil
		}
	}
	entries := history.ActiveBranchEntries()
	if err := r.handle.MaterializeEntries(r.ctx, entries); err != nil {
		return nil, err
	}
	return modelHistory(entries), nil
}

// The roster is mutable Context, independent of the frozen system prompt.
func (r *runState) refreshSubagentRoster() *serverapi.Atom {
	if r.spec.Subagent || r.spec.ToolNames["spawn_agent"] != "builtin:spawn_agent" {
		return nil
	}
	source, ok := r.e.Server.(interface {
		SubagentRoster(context.Context, serverapi.Lookup) (serverapi.Atom, error)
	})
	if !ok {
		return nil
	}
	atom, err := source.SubagentRoster(r.workCtx, r.lookup)
	if err != nil {
		if r.workCtx.Err() != nil {
			return nil
		}
		atom = serverapi.UnavailableSubagentRoster()
	}
	for i := range r.atoms {
		if r.atoms[i].Name == atom.Name {
			r.atoms[i] = atom
			return &r.atoms[i]
		}
	}
	r.atoms = append(r.atoms, atom)
	return &r.atoms[len(r.atoms)-1]
}

func (r *runState) projectSubagentRoster(ctx context.Context) error {
	atom := r.refreshSubagentRoster()
	if atom == nil {
		return nil
	}
	history, err := r.handle.History()
	if err != nil {
		return err
	}
	entries, err := contextprojection.Project([]serverapi.Atom{*atom}, history)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		entry.ParentID = r.branchTip
		written, err := r.handle.Append(ctx, entry)
		if err != nil {
			return err
		}
		r.branchTip = written.ID
		if projected, ok := entryModelMessage(written); ok {
			r.messages = append(r.messages, projected)
		}
	}
	return nil
}
