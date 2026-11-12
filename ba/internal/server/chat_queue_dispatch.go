package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"log"
	"os"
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
	if retainedBinding(replay) {
		return nil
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
	if !snapshot.Paused && state.Status == "running" && state.Source == "runner" && state.RunID != "" {
		pending, err := q.store.Snapshot(ctx, sid)
		if err != nil {
			return err
		}
		for _, item := range pending.Items {
			if pending.Paused {
				break
			}
			if item.Status != chatqueue.Pending || item.RequestID == nil {
				continue
			}
			receipt, err := q.store.Prepared(ctx, sid, *item.RequestID)
			if err != nil {
				return err
			}
			var options preparedQueueOptions
			if len(receipt.Options) == 0 {
				continue
			}
			if err := json.Unmarshal(receipt.Options, &options); err != nil {
				return err
			}
			if options.QueueWhenRunning != nil && !*options.QueueWhenRunning {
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
					if retryBusy {
						message = ""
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
					if err = q.store.FinishClaim(ctx, sid, item.ID); err != nil {
						return err
					}
					_ = clearQueueInputMeta(q.workspace, sid, item.ID)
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
		if item.Status == chatqueue.Delivering && item.RunID != nil && (state.RunID != *item.RunID || state.Status != "running") {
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
		if item.Status == chatqueue.Claimed && (snapshot.Paused || state.Status == "running" || state.MaintenanceRunID != "" || state.Status == "waiting_for_input") {
			continue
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
	if snapshot.Paused || state.Status == "running" || state.MaintenanceRunID != "" || state.Status == "waiting_for_input" {
		return d.broadcastAfter(ctx, sid, initialRevision)
	}
	item, err := q.store.Claim(ctx, sid)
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
		if item.RequestID != nil {
			receipt, lookupErr := q.store.Prepared(ctx, item.SessionID, *item.RequestID)
			if lookupErr != nil {
				return lookupErr
			}
			if receipt.Options != nil {
				options = receipt.Options
			}
		}
		// next_turn_only belongs to the durable Go queue, not Python's strict
		// PreparedSendOptions contract. Keep the stored receipt unchanged.
		var preparationOptions map[string]json.RawMessage
		if err = json.Unmarshal(options, &preparationOptions); err != nil {
			return err
		}
		delete(preparationOptions, "next_turn_only")
		meta, _ := readQueueInputMeta(q.workspace, item.SessionID, item.ID)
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
		var prepared struct {
			Input runner.ChatInput  `json:"input"`
			Env   map[string]string `json:"runtime_env"`
		}
		err = d.prepare(ctx, map[string]any{"session_id": item.SessionID, "user_id": user, "message": item.Content, "client_request_id": item.RequestID, "command_id": item.ID, "options": options, "admission_log_seq": state.AdmissionLogSeq}, &prepared)
		if err == nil {
			if origin != nil {
				prepared.Input.StartReason = "pack-event"
				prepared.Input.PackEvent, _ = json.Marshal(origin)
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
	definitePreparation := errors.As(err, &status) && status.Code >= 400 && status.Code < 500 && status.Code != 408 && status.Code != 429
	rejected := !uncertain && ((!delivered && definitePreparation) || errors.Is(err, runner.ErrQueueFull))
	message := "暂时无法确认消息是否已送达，正在重试"
	if rejected || definitePreparation {
		message = "消息未能开始，请稍后重试"
	}
	recovery, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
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
