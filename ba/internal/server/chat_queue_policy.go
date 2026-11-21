package server

import (
	"context"
	"encoding/json"
	"sort"

	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

type queuedPolicy struct {
	item     chatqueue.Item
	options  sendQueueOptions
	captured bool
}

// Queue position remains the tie breaker, including the existing versioned
// reorder operation. Execution policy belongs to the immutable accepted intent.
func (d *queueDispatcher) pendingPolicies(ctx context.Context, sid string) ([]queuedPolicy, error) {
	snapshot, err := d.business.store.Snapshot(ctx, sid)
	if err != nil {
		return nil, err
	}
	result := []queuedPolicy{}
	for _, item := range snapshot.Items {
		if item.Status != chatqueue.Pending {
			continue
		}
		candidate := queuedPolicy{item: item}
		if item.RequestID != nil {
			receipt, err := d.business.store.Prepared(ctx, sid, *item.RequestID)
			if err != nil {
				return nil, err
			}
			candidate.captured = len(receipt.AppContext) > 0 && string(receipt.AppContext) != "null"
			if len(receipt.Options) > 0 {
				if err := json.Unmarshal(receipt.Options, &candidate.options); err != nil {
					return nil, err
				}
			}
		}
		result = append(result, candidate)
	}
	sort.SliceStable(result, func(i, j int) bool {
		left, right := result[i].options, result[j].options
		// An ordinary turn would change the branch tip the user just approved.
		if (left.ApprovePlan != nil) != (right.ApprovePlan != nil) {
			return left.ApprovePlan != nil
		}
		return left.QueuePriority > right.QueuePriority
	})
	return result, nil
}

// A batch uses the ordinary supplement contract. Inputs needing their own
// branch, native-answer transition, asset resolution or result schema stay solo.
func batchCompatible(a, b queuedPolicy) bool {
	eligible := func(p queuedPolicy) bool {
		o := p.options
		return !p.captured && !p.item.NextTurnOnly && p.item.RequestID != nil && o.BatchKey != "" && o.Answer == nil && o.WhatIf == nil && o.ReplayDecision == nil && len(o.Refs) == 0 && len(o.TopicAssetRefs) == 0 && o.OutputSchema == nil
	}
	if !eligible(a) || !eligible(b) || a.options.BatchKey != b.options.BatchKey {
		return false
	}
	left, right := a.options, b.options
	// Values fetched at consumption and explicit per-input material remain
	// separate. The shared execution settings must agree.
	left.Attachments = nil
	right.Attachments = nil
	left.ContextSources = nil
	right.ContextSources = nil
	left.InputKind = nil
	right.InputKind = nil
	left.ReceivedAt = nil
	right.ReceivedAt = nil
	left.TimeZone = nil
	right.TimeZone = nil
	left.QueuePriority = 0
	right.QueuePriority = 0
	l, _ := json.Marshal(left)
	r, _ := json.Marshal(right)
	return string(l) == string(r)
}

// Submit all batch followers before the leader can start. A dispatcher restart
// rebuilds these commands from the same persistent rows and command IDs.
func (d *queueDispatcher) publishBatchFollowers(ctx context.Context, user string, attempts []chatqueue.Item, state runnerControlState, history sessions.History, sent map[queueAttemptKey]int64) error {
	leaders := map[string]bool{}
	for _, item := range attempts {
		if item.Status == chatqueue.Claimed && item.ExecutionID != nil {
			leaders[*item.ExecutionID] = true
		}
	}
	for _, item := range attempts {
		if item.Status == chatqueue.Delivering && item.RunID != nil && leaders[*item.RunID] {
			_, ended, _, _ := queueAttemptHistory(history, *item.RunID)
			if ended {
				continue
			}
			key := queueAttemptKey{item.SessionID, item.ID}
			if version, ok := sent[key]; ok && version == item.Version {
				continue
			}
			if err := d.publish(ctx, user, item, state, true); err != nil {
				return err
			}
			sent[key] = item.Version
		}
	}
	return nil
}
