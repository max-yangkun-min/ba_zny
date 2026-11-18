package socketiogateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/redis/go-redis/v9"
	"github.com/zishang520/socket.io/servers/socket/v3"
	"log"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runnerstream"
)

// ConfigureSession installs existing owner routing and Go runner projections
// before the gateway accepts clients. It changes neither public wire nor auth.
func (g *Gateway) ConfigureSession(options runnerstream.Factory, access runnerstream.Access, route func(context.Context, string) (string, error), redisOptions *redis.Options) {
	g.route = route
	g.runner = runnerstream.New(g.ctx, redisOptions, options, access, func(ctx context.Context, sid, id string, events []map[string]any, replayed bool, delivered func(bool)) error {
		return g.sendRunner(ctx, sid, id, events, replayed, delivered, access)
	}, func(sid string) {
		g.mu.RLock()
		p := g.peers[sid]
		g.mu.RUnlock()
		if p != nil {
			p.close()
		}
	})
}

// The public edge closes the whole WebSocket with 1009 (message too big) when
// one frame crosses its message limit; a long session replay used to be a
// single turn:events frame. Split at event boundaries with room for the
// envelope. An individual event over the bound still travels alone because a
// log record cannot be split without breaking cursor semantics.
const maxRunnerMessageBytes = 512 << 10

func splitRunnerEvents(events []map[string]any) [][]map[string]any {
	if len(events) == 0 {
		return [][]map[string]any{events}
	}
	frames := make([][]map[string]any, 0, 1)
	current := make([]map[string]any, 0, len(events))
	size := 0
	for _, event := range events {
		encoded, err := json.Marshal(event)
		if err != nil {
			return [][]map[string]any{events}
		}
		if len(current) > 0 && size+len(encoded) > maxRunnerMessageBytes {
			frames = append(frames, current)
			current = make([]map[string]any, 0, len(events))
			size = 0
		}
		current = append(current, event)
		size += len(encoded)
	}
	return append(frames, current)
}

func (g *Gateway) sendRunner(ctx context.Context, sid, id string, events []map[string]any, replayed bool, delivered func(bool), access runnerstream.Access) error {
	g.mu.RLock()
	p := g.peers[sid]
	g.mu.RUnlock()
	if p == nil {
		return errors.New("socket closed")
	}
	p.runnerWrite.Lock()
	defer p.runnerWrite.Unlock()
	deadline := time.NewTimer(5 * time.Second)
	defer deadline.Stop()
	tick := time.NewTicker(20 * time.Millisecond)
	defer tick.Stop()
	for !p.writable() {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-deadline.C:
			return errors.New("slow socket")
		case <-tick.C:
		}
	}
	output := p.runnerOutput[id]
	if output.format != "log" && !p.rawWarning {
		p.rawWarning = true
		log.Printf("deprecated_socket_api event_format=raw replacement=log")
	}
	packets := runnerPackets(id, events, replayed, output)
	if len(packets) == 0 {
		return nil
	}
	ackIndex := len(packets) - 1
	if output.format != "log" {
		ackIndex = -1
		for index, packet := range packets {
			if packet.event == "turn:events" {
				ackIndex = index
			}
		}
	}
	for index, packet := range packets {
		payload := packet.data
		payload["server_time"] = time.Now().UTC().Format(time.RFC3339Nano)
		if delivered == nil || index != ackIndex {
			if err := p.emit(packet.event, payload); err != nil {
				return err
			}
			continue
		}
		if _, pending := p.deliveryPending.LoadOrStore(id, struct{}{}); pending {
			if err := p.emit(packet.event, payload); err != nil {
				return err
			}
			continue
		}
		err := p.emitAck(30*time.Second, packet.event, payload, socket.Ack(func(values []any, err error) {
			p.deliveryPending.Delete(id)
			if err != nil {
				return
			}
			if len(values) > 0 {
				if result, ok := values[0].(map[string]any); ok && result["delivered"] == false {
					return
				}
			}
			go func() {
				ctx, cancel := context.WithTimeout(g.ctx, 5*time.Second)
				defer cancel()
				level, err := access(ctx, p.user, id)
				if err == nil && level == "owner" {
					delivered(true)
				}
			}()
		}))
		if err != nil {
			p.deliveryPending.Delete(id)
			return err
		}
	}
	return nil
}

func sessionID(event string, args []any) string {
	if !(strings.HasPrefix(event, "chat:") || strings.HasPrefix(event, "session:")) {
		return ""
	}
	if len(args) == 0 {
		return ""
	}
	p, _ := args[0].(map[string]any)
	id, _ := p["session_id"].(string)
	return id
}
func (g *Gateway) eventWorker(ctx context.Context, sid string, p *peer, event string, args []any) (string, error) {
	id := sessionID(event, args)
	if id == "" || g.route == nil {
		return p.worker, nil
	}
	worker, err := g.route(ctx, id)
	if err != nil {
		return "", err
	}
	if worker == "" || worker == p.worker {
		return p.worker, nil
	}
	g.mu.RLock()
	_, attached := p.owners[worker]
	g.mu.RUnlock()
	if !attached {
		var result struct {
			Generation string `json:"generation"`
		}
		if err := g.call(ctx, worker, "attach", map[string]any{"sid": sid, "session": p.session}, &result); err != nil {
			return "", err
		}
		g.mu.Lock()
		p.owners[worker] = result.Generation
		g.mu.Unlock()
	}
	return worker, nil
}

func (g *Gateway) beginBatch(ctx context.Context, sid string, p *peer, args []any) (func() ([]any, error), error) {
	if len(args) == 0 {
		return nil, errors.New("missing batch")
	}
	payload, _ := args[0].(map[string]any)
	items, ok := payload["sessions"].([]any)
	if !ok || len(items) > 200 {
		return nil, errors.New("invalid batch")
	}
	type group struct {
		worker, id string
		items      []any
		indices    []int
	}
	groups := []*group{}
	byWorker := map[string]*group{}
	for i, item := range items {
		data, ok := item.(map[string]any)
		if !ok {
			return nil, errors.New("invalid subscription")
		}
		worker, err := g.eventWorker(ctx, sid, p, "session:subscribe", []any{data})
		if err != nil {
			return nil, err
		}
		if byWorker[worker] == nil {
			current := &group{worker: worker, id: fmt.Sprintf("%s-%d", g.instance, g.sequence.Add(1))}
			byWorker[worker] = current
			groups = append(groups, current)
		}
		current := byWorker[worker]
		current.items = append(current.items, data)
		current.indices = append(current.indices, i)
	}
	for _, group := range groups {
		var accepted map[string]any
		if err := g.call(ctx, group.worker, "begin", map[string]any{"sid": sid, "event": "session:subscribe_batch", "args": encode([]any{map[string]any{"sessions": group.items}}), "request_id": group.id, "budget": 5}, &accepted); err != nil {
			return nil, err
		}
	}
	return func() ([]any, error) {
		results := make([]any, len(items))
		for _, group := range groups {
			var result wireValue
			if err := g.call(ctx, group.worker, "result", map[string]any{"request_id": group.id}, &result); err != nil {
				return nil, err
			}
			decoded, err := decode(result)
			if err != nil {
				return nil, err
			}
			values, ok := decoded.([]any)
			if !ok || len(values) != 1 {
				return nil, errors.New("invalid batch ACK")
			}
			data, ok := values[0].(map[string]any)
			if !ok {
				return nil, errors.New("invalid batch ACK")
			}
			entries, ok := data["results"].([]any)
			if !ok || len(entries) != len(group.indices) {
				return nil, errors.New("invalid batch results")
			}
			for i, r := range entries {
				results[group.indices[i]] = r
			}
		}
		return []any{map[string]any{"ok": true, "results": results}}, nil
	}, nil
}

// QuerySession uses the existing local runner source; service authentication is
// enforced by the internal HTTP handler that owns this query.
func (g *Gateway) QuerySession(ctx context.Context, id string, query func(runnerstream.Source) (any, bool, error)) (any, error) {
	return g.runner.Query(ctx, id, query)
}

func anonymousEventAllowed(event string, args []any, id string) bool {
	if event == "session:subscribe_batch" {
		if len(args) == 0 {
			return false
		}
		payload, ok := args[0].(map[string]any)
		if !ok {
			return false
		}
		items, ok := payload["sessions"].([]any)
		if !ok || len(items) > 200 {
			return false
		}
		for _, item := range items {
			data, ok := item.(map[string]any)
			if !ok || data["session_id"] != id {
				return false
			}
		}
		return true
	}
	if !(strings.HasPrefix(event, "chat:") || event == "session:subscribe" || event == "session:unsubscribe") {
		return false
	}
	return sessionID(event, args) == id
}
