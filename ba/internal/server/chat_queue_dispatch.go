package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"log"
	"os"
	"strings"
	"sync"
	"time"

	"golang.org/x/sync/errgroup"

	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/packevents"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
)

type queueAttemptKey struct{ session, item string }
type queueDispatchLock struct {
	sync.Mutex
	refs int
}

type queueDispatcher struct {
	business   queueBusiness
	history    func(context.Context, string) (sessions.History, error)
	prepare    func(context.Context, any, any) error
	queue      runner.Redis
	key        []byte
	sent       sync.Map
	mu         sync.Mutex
	locks      map[string]*queueDispatchLock
	ready      func() bool
	packSource func(context.Context, string, string, string) (*packevents.Source, error)
}

func (d *queueDispatcher) scan(ctx context.Context) error {
	ids, err := d.business.store.RecoverableSessions(ctx)
	if err != nil {
		return err
	}
	// Completed sessions leave RecoverableSessions. Revisit retained attempt
	// buckets as well so their final delivery markers can be discarded.
	seen := make(map[string]bool, len(ids))
	for _, sid := range ids {
		seen[sid] = true
	}
	d.sent.Range(func(k, _ any) bool {
		sid := k.(string)
		if !seen[sid] {
			ids = append(ids, sid)
			seen[sid] = true
		}
		return true
	})
	var group errgroup.Group
	group.SetLimit(8)
	for _, sid := range ids {
		group.Go(func() error {
			if err := d.dispatch(ctx, sid); err != nil && ctx.Err() == nil {
				log.Printf("queue dispatch deferred: session=%s error=%v", sid, err)
			}
			return nil
		})
	}
	group.Wait()
	return ctx.Err()
}

func (d *queueDispatcher) dispatch(ctx context.Context, sid string) error {
	d.mu.Lock()
	if d.locks == nil {
		d.locks = map[string]*queueDispatchLock{}
	}
	lock := d.locks[sid]
	if lock == nil {
		lock = &queueDispatchLock{}
		d.locks[sid] = lock
	}
	lock.refs++
	d.mu.Unlock()
	lock.Lock()
	defer func() {
		lock.Unlock()
		d.mu.Lock()
		lock.refs--
		if lock.refs == 0 {
			delete(d.locks, sid)
		}
		d.mu.Unlock()
	}()
	return d.dispatchSession(ctx, sid)
}

func (d *queueDispatcher) dispatchSession(ctx context.Context, sid string) error {
	// Only the per-session dispatch lock accesses this bucket's contents.
	bucket, _ := d.sent.LoadOrStore(sid, make(map[queueAttemptKey]int64))
	sent := bucket.(map[queueAttemptKey]int64)
	active := make(map[queueAttemptKey]bool)
	defer func() {
		for key := range sent {
			if !active[key] {
				delete(sent, key)
			}
		}
		if len(sent) == 0 {
			d.sent.Delete(sid)
		}
	}()
	q := d.business
	var user string
	var replay sql.NullString
	err := q.store.DB.QueryRowContext(ctx, "SELECT s.user_id,s.replay_state FROM sessions s WHERE s.id="+sqlBind(q.store.Postgres, 1), sid).Scan(&user, &replay)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	history, err := d.history(ctx, sid)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err = q.reconcile(ctx, sid); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	attempts, err := q.store.Attempts(ctx, sid)
	if err != nil {
		return err
	}
	var state runnerControlState
	if q.controlHistory != nil {
		state, err = q.controlHistory(ctx, sid, history)
	} else {
		state, err = q.control(ctx, sid)
	}
	if err != nil {
		return err
	}
	snapshot, err := q.store.State(ctx, sid)
	if err != nil {
		return err
	}
	initialRevision := snapshot.Revision
	if !retainedBinding(replay) && !snapshot.Paused && state.Status == "running" && state.Source == "runner" && state.RunID != "" {
		pending, err := q.store.Snapshot(ctx, sid)
		if err != nil {
			return err
		}
		for _, item := range pending.Items {
			if pending.Paused {
				break
			}
			if item.Status != chatqueue.Pending || item.NextTurnOnly || item.RequestID == nil {
				continue
			}
			receipt, err := q.store.Prepared(ctx, sid, *item.RequestID)
			if err != nil {
				return err
			}
			if autoSteer(receipt) {
				if _, err := q.deliver(ctx, sid, item.ID, item.Version); err != nil {
					return err
				}
				sent[queueAttemptKey{sid, item.ID}] = item.Version + 1
			}
		}
		// Include newly delivered attempts in retry tracking below.
		attempts, err = q.store.Attempts(ctx, sid)
		if err != nil {
			return err
		}
	}
	if err := d.publishBatchFollowers(ctx, user, attempts, state, history, sent); err != nil {
		return err
	}
	claimedRuns := map[string]bool{}
	for _, item := range attempts {
		if item.Status == chatqueue.Claimed && item.ExecutionID != nil {
			claimedRuns[*item.ExecutionID] = true
		}
	}
	for _, item := range attempts {
		key := queueAttemptKey{sid, item.ID}
		active[key] = true
		if item.Status == chatqueue.Claimed && item.ExecutionID != nil {
			started, ended, rejected, busy := queueAttemptHistory(history, *item.ExecutionID)
			if ended {
				if rejected && !started {
					retryBusy := false
					if busy && item.RequestID != nil && *item.RequestID != "" {
						// Only an explicit refusal plus strict non-consumption
						// evidence can release this attempt for fresh admission.
						evidence, readErr := sessions.ReadRequestEvidenceAt(q.workspace, sid, *item.RequestID)
						retryBusy = readErr == nil && evidence.Status == "not_found"
					}
					message := "消息未能开始，请稍后重试"
					duplicateApproval := false
					encodedRunID, _ := json.Marshal(*item.ExecutionID)
					for _, entry := range history.Entries {
						if entry.Kind != "run_rejected" || string(entry.Extra["run_id"]) != string(encodedRunID) {
							continue
						}
						switch string(entry.Extra["reason"]) {
						case `"plan_changed"`:
							message = "计划已更新，请重新确认"
						case `"plan_already_approved"`:
							duplicateApproval = true
						default:
							continue
						}
						break
					}
					if duplicateApproval {
						if err = q.store.CancelAttempt(ctx, item); err != nil {
							return err
						}
						continue
					}
					if retryBusy {
						message = ""
					}
					if !retryBusy && q.readonly != nil {
						if handled, err := q.settleUnstartedSubagent(ctx, item, message); err != nil {
							return err
						} else if handled {
							continue
						}
					}
					if _, changed, err := q.store.RecoverAttempt(ctx, item, message, true); err != nil {
						return err
					} else if changed && !retryBusy {
						reason := "run_failed"
						if _, err = q.store.Pause(ctx, sid, true, &reason, false); err != nil {
							return err
						}
					}
				} else {
					// A lease/run_start is not proof that this input was appended.
					// Ended owners cannot append later, so reconcile against the
					// complete durable journal before declaring consumption.
					if item.RequestID != nil {
						evidence, evidenceErr := sessions.ReadRequestEvidenceAt(q.workspace, sid, *item.RequestID)
						if evidenceErr != nil {
							return evidenceErr
						}
						// A durable pre-LLM rejection is consumed evidence for this
						// attempt, even though no user message entered model history.
						if evidence.Status != "consumed" || evidence.ExecutionID != *item.ExecutionID {
							if evidence.Status != "not_found" {
								return fmt.Errorf("queue request consumption identity is unresolved: %s", item.ID)
							}
							if _, _, err := q.store.RecoverAttempt(ctx, item, "消息尚未被执行，请确认后重试", true); err != nil {
								return err
							}
							reason := "run_failed"
							if _, err := q.store.Pause(ctx, sid, true, &reason, false); err != nil {
								return err
							}
							continue
						}
					}
					if err = q.store.FinishClaim(ctx, sid, item.ID); err != nil {
						return err
					}
					if item.RequestID != nil {
						if err = clearQueueRequestContext(q.workspace, sid, *item.RequestID); err != nil {
							return err
						}
					}
				}
				continue
			}
			if started {
				sent[key] = item.Version
				continue
			}
		}
		if item.Status == chatqueue.Delivering && item.RunID != nil && (state.RunID != *item.RunID || state.Status != "running") && !claimedRuns[*item.RunID] {
			if err = q.reconcile(ctx, sid); err != nil {
				return err
			}
			if _, err = q.store.ReleaseDeliveries(ctx, sid, item.RunID); err != nil {
				return err
			}
			continue
		}
		if v, ok := sent[key]; ok && v == item.Version {
			continue
		}
		if item.Status == chatqueue.Claimed {
			if snapshot.Paused || state.Status == "running" || state.MaintenanceRunID != "" {
				continue
			}
			if state.Status == "waiting_for_input" {
				// An admitted answer can survive a crash before preparation or
				// a temporary preparation failure while its native pause remains.
				// Ordinary claimed inputs must still wait for that pause to end.
				if item.RequestID == nil {
					continue
				}
				receipt, err := q.store.Prepared(ctx, sid, *item.RequestID)
				if err != nil {
					return err
				}
				var options sendQueueOptions
				if len(receipt.Options) > 0 {
					if err := json.Unmarshal(receipt.Options, &options); err != nil {
						return err
					}
				}
				if options.Answer == nil && !(options.executing() && sessions.LegacyPlanningPause(history)) {
					continue
				}
			}
		}
		uncertain := true
		if item.Error != nil {
			retry, err := q.store.RetryAttempt(ctx, item)
			if err != nil {
				return err
			}
			if retry == nil {
				continue
			}
			item = *retry
		}
		if err = d.publish(ctx, user, item, state, uncertain); err != nil {
			return err
		}
		sent[key] = item.Version
	}
	snapshot, err = q.store.State(ctx, sid)
	if err != nil {
		return err
	}
	if snapshot.Paused || state.Status == "running" || state.MaintenanceRunID != "" {
		return d.broadcastAfter(ctx, sid, initialRevision)
	}
	candidates, err := d.pendingPolicies(ctx, sid)
	if err != nil {
		return err
	}
	var selected string
	if state.Status == "waiting_for_input" {
		for _, candidate := range candidates {
			if candidate.options.Answer != nil || candidate.options.executing() && sessions.LegacyPlanningPause(history) {
				selected = candidate.item.ID
				break
			}
		}
		if selected == "" {
			for _, candidate := range candidates {
				if candidate.options.ReleaseNativeWait {
					runtime := chatRuntime{business: q, queue: d.queue}
					_, err := runtime.stopWaiting(ctx, sid, state.RunID)
					return err
				}
			}
			return d.broadcastAfter(ctx, sid, initialRevision)
		}
	} else if len(candidates) > 0 {
		selected = candidates[0].item.ID
	}
	followers := []string{}
	if !retainedBinding(replay) && state.Status != "waiting_for_input" && len(candidates) > 0 && candidates[0].item.ID == selected {
		for _, candidate := range candidates[1:] {
			if batchCompatible(candidates[0], candidate) {
				followers = append(followers, candidate.item.ID)
			}
		}
	}
	item, err := q.store.ClaimBatch(ctx, sid, selected, followers)
	if err != nil {
		return err
	}
	if item == nil {
		return d.broadcastAfter(ctx, sid, initialRevision)
	}
	key := queueAttemptKey{sid, item.ID}
	active[key] = true
	latest, err := q.store.State(ctx, sid)
	if err != nil {
		return err
	}
	if latest.Paused {
		_, _, err = q.store.RecoverAttempt(ctx, *item, "", true)
		return err
	}
	if len(followers) > 0 {
		attempts, err := q.store.Attempts(ctx, sid)
		if err != nil {
			return err
		}
		if err := d.publishBatchFollowers(ctx, user, attempts, state, history, sent); err != nil {
			return err
		}
	}
	if err = d.publish(ctx, user, *item, state, false); err != nil {
		return err
	}
	sent[key] = item.Version
	return d.broadcastAfter(ctx, sid, initialRevision)
}

func queueAttemptHistory(history sessions.History, id string) (started, ended, rejected, busy bool) {
	var otherRejection, terminal bool
	for _, entry := range history.Entries {
		var run string
		_ = json.Unmarshal(entry.Extra["run_id"], &run)
		if run != id {
			continue
		}
		switch entry.Kind {
		case "run_start":
			started = true
		case "run_end":
			ended = true
			terminal = true
		case "run_rejected":
			ended = true
			rejected = true
			var reason string
			if json.Unmarshal(entry.Extra["reason"], &reason) == nil && reason == "busy" {
				busy = true
			} else {
				otherRejection = true
			}
		}
	}
	busy = busy && !started && !terminal && !otherRejection
	return
}

func (d *queueDispatcher) publish(ctx context.Context, user string, item chatqueue.Item, state runnerControlState, uncertain bool) error {
	q := d.business
	var err error
	var origin *packevents.Source
	if item.RequestID != nil && d.packSource != nil {
		origin, err = d.packSource(ctx, user, item.SessionID, *item.RequestID)
		if errors.Is(err, packevents.ErrUnavailable) {
			_, changed, recoveryErr := q.store.RecoverAttempt(ctx, item, "百变包已停用", true)
			if recoveryErr != nil {
				return recoveryErr
			}
			if changed {
				_, recoveryErr = q.store.Cancel(ctx, item.SessionID, item.ID, nil)
			}
			return recoveryErr
		}
		if err != nil {
			return err
		}
	}
	delivered := false
	if item.Status == chatqueue.Delivering {
		payload, payloadErr := q.supplementPayload(ctx, item)
		if payloadErr != nil {
			return payloadErr
		}
		err = q.command(ctx, item.SessionID, runner.Command{ID: item.ID, Kind: "AppendInput", Payload: payload})
		delivered = true
	} else {
		options := json.RawMessage(`{}`)
		var message json.RawMessage
		message, _ = json.Marshal(item.Content)
		var captured json.RawMessage
		var resolution string
		if item.RequestID != nil {
			receipt, lookupErr := q.store.Prepared(ctx, item.SessionID, *item.RequestID)
			if lookupErr != nil {
				return lookupErr
			}
			if receipt.Options != nil {
				options = receipt.Options
			}
			message, err = receipt.CurrentMessage(item.Content)
			if err != nil {
				return err
			}
			captured = receipt.AppContext
			resolution = receipt.ReplayResolution
		}
		// next_turn_only belongs to the durable Go queue, not Python's strict
		// PreparedSendOptions contract. Keep the stored receipt unchanged.
		var preparationOptions map[string]json.RawMessage
		if err = json.Unmarshal(options, &preparationOptions); err != nil {
			return err
		}
		var intent sendQueueOptions
		if err := json.Unmarshal(options, &intent); err != nil {
			return err
		}
		delete(preparationOptions, "approve_plan")
		if intent.ModeOverride != nil {
			preparationOptions["mode"], _ = json.Marshal(*intent.ModeOverride)
			delete(preparationOptions, "mode_override")
		}
		source := queuedInputSource(item, options)
		delete(preparationOptions, "input_source")
		delete(preparationOptions, "next_turn_only")
		for _, name := range []string{"queue_priority", "release_native_wait", "batch_key"} {
			delete(preparationOptions, name)
		}
		meta := chatqueue.InputMeta{
			InputKind:  item.InputKind,
			ReceivedAt: item.ReceivedAt,
			TimeZone:   item.TimeZone,
		}
		if meta.ReceivedAt == "" && item.CreatedAt != "" {
			meta.ReceivedAt = item.CreatedAt
		}
		for key, value := range map[string]string{
			"input_kind":  meta.InputKind,
			"received_at": meta.ReceivedAt,
			"time_zone":   meta.TimeZone,
		} {
			if value == "" {
				continue
			}
			if existing, exists := preparationOptions[key]; !exists || string(existing) == "null" {
				if encodedValue, marshalErr := json.Marshal(value); marshalErr == nil {
					preparationOptions[key] = encodedValue
				}
			}
		}
		options, err = json.Marshal(preparationOptions)
		if err != nil {
			return err
		}
		replayMetadata, replayErr := sessionReplayMetadata(ctx, q.store.DB, q.store.Postgres, item.SessionID)
		if replayErr != nil {
			return replayErr
		}
		playback := replayMetadata.Status == "replay"
		exitNativeReplay := false
		if playback {
			var explicitDecision string
			_ = json.Unmarshal(preparationOptions["replay_decision"], &explicitDecision)
			if explicitDecision != "" && !strings.HasPrefix(resolution, "keep_replay:") {
				resolution = explicitDecision
			}
			_, turn, native, err := q.nativeReplayTurn(ctx, item.SessionID, user)
			if err != nil {
				return err
			}
			if native {
				recorded := recordedReplayInput(message, turn, resolution)
				playback = recorded != nil
				if playback {
					message = recorded
				}
				exitNativeReplay = !playback
			}
		}
		if err := touchSession(ctx, q.store.DB, q.store.Postgres, item.SessionID); err != nil {
			return err
		}
		if playback {
			var input runner.ChatInput
			fields := map[string]any{"message": message, "client_request_id": item.RequestID, "command_id": item.ID, "start_reason": "replay"}
			for _, field := range []string{"input_kind", "received_at", "time_zone", "context_attachments", "refs", "topic_asset_refs", "headless", "output_schema"} {
				if raw, ok := preparationOptions[field]; ok {
					fields[field] = raw
				}
			}
			raw, _ := json.Marshal(fields)
			if err = json.Unmarshal(raw, &input); err != nil {
				return err
			}
			_, err = d.queue.SubmitRun(ctx, runner.RunRequest{SessionID: item.SessionID, UserID: user, RunID: *item.ExecutionID, Kind: "start", Input: &input, ExpectedAdmissionLogSeq: &state.AdmissionLogSeq})
			return err
		}

		var prepared struct {
			Input  runner.ChatInput  `json:"input"`
			Env    map[string]string `json:"runtime_env"`
			Answer map[string]any    `json:"askuser_answer"`
		}
		err = d.prepare(ctx, map[string]any{"session_id": item.SessionID, "user_id": user, "message": message, "app_context": captured, "client_request_id": item.RequestID, "command_id": item.ID, "options": options, "admission_log_seq": state.AdmissionLogSeq}, &prepared)
		if err == nil && intent.ApprovePlan != nil {
			prepared.Input.ApprovePlan = intent.ApprovePlan
			prepared.Input.ModeOverride = "executing"
			err = prepared.Input.ValidatePlanApproval()
			prepared.Answer = nil
		}
		if err == nil && prepared.Answer != nil {
			call, _ := prepared.Answer["tool_call_id"].(string)
			if text, _ := prepared.Answer["answer"].(string); text == "" {
				prepared.Answer["answer"] = sessions.ExchangeInputText(prepared.Input.Message)
			}
			// The durable input owns pre-start recovery, including full Context.
			// Legacy standalone answer recovery must not submit a partial input.
			resume := false
			answer, answerErr := PrepareRunnerAnswerWithMeta(ctx, q.workspace, d.queue, item.SessionID, user, call, prepared.Answer, *item.ExecutionID, &resume, AnswerReceptionMeta{ClientRequestID: prepared.Input.ClientRequestID, ReceivedAt: prepared.Input.ReceivedAt, TimeZone: prepared.Input.TimeZone})
			err = answerErr
			if err == nil && answer.RunID != *item.ExecutionID {
				err = ErrNoPendingQuestion
			}
			if err == nil {
				prepared.Input.StartReason, prepared.Input.BranchTip = "ask-user-resume", answer.BranchTip
				state.AdmissionLogSeq = answer.AdmissionLogSeq
			}
		}

		if err == nil {
			prepared.Input.InputSource = source
			prepared.Input.RecordWorkspaceSnapshots = replayMetadata.RecordWorkspace
			if origin != nil {
				prepared.Input.StartReason = "pack-event"
				prepared.Input.PackEvent, _ = json.Marshal(origin)
			}
			if exitNativeReplay {
				prepared.Input.StartReason = "replay-fallback"
			}
			var encrypted string
			encrypted, err = serviceauth.EncryptRuntimeEnv(d.key, item.SessionID, *item.ExecutionID, prepared.Env)
			if err == nil {
				delivered = true
				_, err = d.queue.SubmitRun(ctx, runner.RunRequest{SessionID: item.SessionID, UserID: user, RunID: *item.ExecutionID, Kind: "start", Input: &prepared.Input, RuntimeEnv: encrypted, ExpectedAdmissionLogSeq: &state.AdmissionLogSeq})
			}
		}
	}
	if err == nil {
		return nil
	}
	var status *serverapi.StatusError
	definitePreparation := (errors.As(err, &status) && status.Code >= 400 && status.Code < 500 && status.Code != 408 && status.Code != 429) || errors.Is(err, ErrNoPendingQuestion) || errors.Is(err, ErrOldChildQuestion)
	rejected := !uncertain && ((!delivered && definitePreparation) || errors.Is(err, runner.ErrQueueFull))
	message := "暂时无法确认消息是否已送达，正在重试"
	if rejected || definitePreparation {
		message = "消息未能开始，请稍后重试"
		if definitePreparation && status != nil {
			var body struct {
				Detail string `json:"detail"`
			}
			if json.Unmarshal([]byte(status.Body), &body) == nil && body.Detail != "" {
				message = body.Detail
			}
		}
	}
	recovery, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if rejected && !delivered && definitePreparation && q.readonly != nil && item.Status == chatqueue.Claimed {
		if handled, settleErr := q.settleUnstartedSubagent(recovery, item, message); settleErr != nil {
			return errors.Join(err, settleErr)
		} else if handled {
			return nil
		}
	}
	if _, changed, recoveryErr := q.store.RecoverAttempt(recovery, item, message, rejected); recoveryErr != nil {
		return errors.Join(err, recoveryErr)
	} else if changed && (rejected || definitePreparation) {
		// Recovery cannot prove an earlier enqueue failed, so keep its execution
		// ID. A definite preparation error still needs user action: retrying it
		// every scan only grows revisions and broadcasts unchanged queue bodies.
		reason := "run_failed"
		if _, pauseErr := q.store.Pause(recovery, item.SessionID, true, &reason, false); pauseErr != nil {
			return errors.Join(err, pauseErr)
		}
	}
	_ = d.broadcast(recovery, item.SessionID)
	return err
}

func (d *queueDispatcher) broadcast(ctx context.Context, sid string) error {
	snapshot, err := d.business.store.Snapshot(ctx, sid)
	if err != nil {
		return err
	}
	if d.business.broadcast != nil {
		return d.business.broadcast(ctx, "chat:queue:updated", sid, snapshot)
	}
	return nil
}

func (d *queueDispatcher) run(ctx context.Context) error {
	sub := d.queue.Client.Subscribe(ctx, "runner:queue-pending")
	defer sub.Close()
	messages := sub.Channel()
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	var work sync.WaitGroup
	defer work.Wait()
	var pendingMu sync.Mutex
	pending := map[string]bool{}
	launch := func(key string, run func() error) {
		pendingMu.Lock()
		if _, exists := pending[key]; exists {
			pending[key] = true
			pendingMu.Unlock()
			return
		}
		pending[key] = false
		pendingMu.Unlock()
		work.Add(1)
		go func() {
			defer work.Done()
			for {
				if ctx.Err() != nil {
					pendingMu.Lock()
					delete(pending, key)
					pendingMu.Unlock()
					return
				}
				if d.ready == nil || d.ready() {
					if err := run(); err != nil && ctx.Err() == nil {
						log.Printf("queue dispatch deferred: %v", err)
					}
				}
				pendingMu.Lock()
				if pending[key] {
					pending[key] = false
					pendingMu.Unlock()
					continue
				}
				delete(pending, key)
				pendingMu.Unlock()
				return
			}
		}()
	}
	launch("", func() error { return d.scan(ctx) })
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
			launch("", func() error { return d.scan(ctx) })
		case msg, ok := <-messages:
			if !ok {
				return ctx.Err()
			}
			sid := msg.Payload
			if sid != "" {
				launch(sid, func() error { return d.dispatch(ctx, sid) })
			}
		}
	}
}

func (d *queueDispatcher) broadcastAfter(ctx context.Context, sid string, revision int64) error {
	snapshot, err := d.business.store.State(ctx, sid)
	if err != nil {
		return err
	}
	if snapshot.Revision != revision && d.business.broadcast != nil {
		return d.broadcast(ctx, sid)
	}
	return nil
}
