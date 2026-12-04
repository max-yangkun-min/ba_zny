package socketiogateway

import (
	"context"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runnerstream"
	"github.com/blade-hq/blade-agent/ba/internal/sessioncap"
)

type subscriptionRequest struct {
	SessionID string `json:"session_id"`
	After     uint64 `json:"after_log_seq"`
	Format    string `json:"event_format"`
	Resume    bool   `json:"resume"`
	Context   bool   `json:"include_context"`
	Mode      string `json:"mode"`
	Tokens    bool   `json:"stream_tokens"`
}

type statusSubscriptionReply struct {
	OK       bool `json:"ok"`
	Running  bool `json:"is_running"`
	LeftFull bool `json:"left_full"`
}

func (g *Gateway) beginSubscription(ctx context.Context, sid string, p *peer, item subscriptionRequest,
	slots chan struct{}, prepare func(context.Context, runnerstream.Source) (bool, error),
) (func() error, error) {
	output := runnerOutput{format: item.Format, resume: item.Resume}
	scope := runnerstream.Scope{Context: item.Context, Status: item.Mode == "status", Tokens: item.Tokens}
	return g.runner.BeginSubscribeWithOptions(ctx, sid, p.user, item.SessionID, scope, item.After, runnerstream.SubscribeOptions{
		Slots: slots, Prepare: prepare,
		Send: func(ctx context.Context, sid, id string, events []runnerstream.Wire, replayed bool, delivered func(bool)) error {
			return g.sendRunner(ctx, sid, id, events, replayed, delivered, output)
		},
	})
}

// Enqueue in relay order so later unsubscribe controls cannot overtake the
// batch. The session actors bound the expensive installation work separately.
func (g *Gateway) subscribeStatusBatch(r record, p *peer) {
	ctx, cancel := context.WithTimeout(g.ctx, 4*time.Second)
	slots := make(chan struct{}, 8)
	results := make([]statusSubscriptionReply, len(r.Subscriptions))
	var pending sync.WaitGroup
	seen := make(map[string]bool, len(r.Subscriptions))
	anonymousID := sessioncap.SessionID(p.user)
	g.mu.RLock()
	for i, item := range r.Subscriptions {
		id := item.SessionID
		if g.peers[r.SID] != p || id == "" || seen[id] || item.Mode != "status" || !item.Context ||
			(anonymousID != "" && anonymousID != id) {
			continue
		}
		seen[id] = true
		var running bool
		wait, err := g.beginSubscription(ctx, r.SID, p, item, slots, func(ctx context.Context, source runnerstream.Source) (bool, error) {
			var rebuilt bool
			var err error
			running, rebuilt, err = g.subscriptionRunning(ctx, id, source)
			return rebuilt, err
		})
		if err != nil {
			continue
		}
		p.join(id + ":status")
		if p.hasRoom(id) {
			p.leave(id)
			p.leave(id + ":tokens")
			p.leave(id + ":shared:tokens")
			results[i].LeftFull = true
		}
		pending.Add(1)
		go func() {
			defer pending.Done()
			if wait() == nil {
				results[i].OK = true
				results[i].Running = running
			}
		}()
	}
	g.mu.RUnlock()
	g.wg.Add(1)
	go func() {
		defer g.wg.Done()
		defer cancel()
		pending.Wait()
		g.replyControl(r, true, results)
	}()
}
