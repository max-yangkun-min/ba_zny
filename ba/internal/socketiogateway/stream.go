package socketiogateway

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"
	"github.com/zishang520/socket.io/servers/socket/v3"
)

var snapshot = redis.NewScript(`return {redis.call('XRANGE', KEYS[1], '(' .. ARGV[1], '+', 'COUNT', 256), redis.call('GET', KEYS[2]) or '0-0'}`)

type record struct {
	Op            string                `json:"op"`
	Event         string                `json:"event"`
	SID           string                `json:"sid"`
	Room          string                `json:"room"`
	UserID        string                `json:"user_id"`
	Instance      string                `json:"instance"`
	RequestID     string                `json:"request_id"`
	Args          wireValue             `json:"args"`
	To            any                   `json:"to"`
	Skip          any                   `json:"skip_sid"`
	Correlation   string                `json:"correlation"`
	Worker        string                `json:"worker"`
	SessionID     string                `json:"session_id"`
	After         uint64                `json:"after_log_seq"`
	Format        string                `json:"event_format"`
	Resume        bool                  `json:"resume"`
	Context       bool                  `json:"include_context"`
	Mode          string                `json:"mode"`
	Tokens        bool                  `json:"stream_tokens"`
	Subscriptions []subscriptionRequest `json:"subscriptions"`
}
type streamRow struct {
	id, prev string
	record   record
}

func parseSnapshot(data []any) ([]streamRow, string, error) {
	if len(data) != 2 {
		return nil, "", errors.New("invalid stream snapshot")
	}
	tail, ok := data[1].(string)
	if !ok {
		return nil, "", errors.New("invalid stream tail")
	}
	rows, ok := data[0].([]any)
	if !ok {
		return nil, tail, errors.New("invalid stream rows")
	}
	out := make([]streamRow, 0, len(rows))
	for _, r := range rows {
		pair, ok := r.([]any)
		if !ok || len(pair) != 2 {
			return nil, tail, errors.New("invalid stream row")
		}
		id, ok := pair[0].(string)
		if !ok {
			return nil, tail, errors.New("invalid stream id")
		}
		fields, ok := pair[1].([]any)
		if !ok || len(fields)%2 != 0 {
			return nil, tail, errors.New("invalid stream fields")
		}
		values := map[string]string{}
		for i := 0; i < len(fields); i += 2 {
			k, kok := fields[i].(string)
			v, vok := fields[i+1].(string)
			if !kok || !vok {
				return nil, tail, errors.New("invalid stream field")
			}
			values[k] = v
		}
		row := streamRow{id: id, prev: values["prev"]}
		if err := json.Unmarshal([]byte(values["record"]), &row.record); err != nil {
			return nil, tail, err
		}
		out = append(out, row)
	}
	return out, tail, nil
}
func continuous(rows []streamRow, after, tail string) bool {
	if len(rows) == 0 {
		return after == tail
	}
	for _, row := range rows {
		if row.prev != after {
			return false
		}
		after = row.id
	}
	return true
}
func (g *Gateway) relay(after string) {
	for g.ctx.Err() == nil {
		data, err := snapshot.Run(g.ctx, g.redis, []string{prefix + "out", prefix + "tail"}, after).Slice()
		if err != nil {
			select {
			case <-g.ctx.Done():
				return
			case <-time.After(time.Second):
			}
			continue
		}
		rows, tail, err := parseSnapshot(data)
		if err != nil || !continuous(rows, after, tail) {
			log.Printf("socket output interrupted; reconnecting local clients")
			if tail != "" {
				after = tail
			}
			g.resync()
			continue
		}
		for _, row := range rows {
			g.deliver(row.record)
			after = row.id
		}
		if len(rows) == 256 {
			continue
		}
		_, err = g.reader.XRead(g.ctx, &redis.XReadArgs{Streams: []string{prefix + "out", after}, Count: 1, Block: time.Second}).Result()
		if err != nil && err != redis.Nil && g.ctx.Err() == nil {
			select {
			case <-g.ctx.Done():
				return
			case <-time.After(time.Second):
			}
		}
	}
}
func stringsOf(v any) map[string]bool {
	result := map[string]bool{}
	switch x := v.(type) {
	case string:
		result[x] = true
	case []any:
		for _, v := range x {
			if s, ok := v.(string); ok {
				result[s] = true
			}
		}
	}
	return result
}
func (g *Gateway) members(room string) (map[string]bool, error) {
	if g.roomMembers == nil {
		return nil, nil
	}
	ctx, cancel := context.WithTimeout(g.ctx, 2*time.Second)
	defer cancel()
	return g.roomMembers(ctx, room)
}

func (g *Gateway) deliver(r record) {
	if r.Instance != "" && r.Instance != g.instance {
		return
	}
	if r.Op != "emit" {
		g.control(r)
		return
	}
	value, err := decode(r.Args)
	if err != nil {
		g.resync()
		return
	}
	args, ok := value.([]any)
	if !ok {
		g.resync()
		return
	}
	to, skip := stringsOf(r.To), stringsOf(r.Skip)
	type candidate struct {
		peer   *peer
		direct bool
		rooms  []string
	}
	type roomAccess struct {
		members map[string]bool
		err     error
	}
	var candidates []candidate
	localRooms := make(map[string]roomAccess)
	g.mu.RLock()
	for sid, p := range g.peers {
		if skip[sid] || !p.receivesRelay() {
			continue
		}
		c := candidate{peer: p, direct: r.To == nil || to[sid]}
		if len(to) != 0 {
			rooms := p.rooms()
			for _, room := range rooms {
				if room != sid && to[room] {
					c.rooms = append(c.rooms, room)
					localRooms[room] = roomAccess{}
				}
			}
		}
		if c.direct || len(c.rooms) != 0 {
			candidates = append(candidates, c)
		}
	}
	g.mu.RUnlock()

	// Keep access checks in relay order and only query rooms with local recipients.
	for room := range localRooms {
		members, err := g.members(room)
		localRooms[room] = roomAccess{members: members, err: err}
	}
	for _, c := range candidates {
		p := c.peer
		match := c.direct
		for _, room := range c.rooms {
			access := localRooms[room]
			if access.err != nil {
				p.close()
				match = false
				break
			}
			match = match || access.members == nil || access.members[p.user]
		}
		if !match || !p.receivesRelay() {
			continue
		}
		send := append([]any(nil), args...)
		if r.Correlation != "" {
			correlation, worker := r.Correlation, r.Worker
			send = append(send, socket.Ack(func(values []any, err error) {
				if err != nil {
					return
				}
				go func() {
					ctx, cancel := context.WithTimeout(g.ctx, 5*time.Second)
					defer cancel()
					var result map[string]any
					_ = g.call(ctx, worker, "ack", map[string]any{"correlation": correlation, "args": encode(values)}, &result)
				}()
			}))
			_ = p.emitAck(30*time.Second, r.Event, send...)
		} else {
			_ = p.emit(r.Event, send...)
		}
	}
}
func (g *Gateway) control(r record) {
	g.mu.RLock()
	p := g.peers[r.SID]
	g.mu.RUnlock()
	var data any
	ok := true
	switch r.Op {
	case "runner_subscribe":
		if p == nil || g.runner == nil {
			ok = false
			break
		}
		// Leave room for the Redis reply before the worker stops waiting (6s).
		ctx, cancel := context.WithTimeout(g.ctx, 5*time.Second)
		item := subscriptionRequest{SessionID: r.SessionID, After: r.After, Format: r.Format,
			Resume: r.Resume, Context: r.Context, Mode: r.Mode, Tokens: r.Tokens}
		wait, err := g.beginSubscription(ctx, r.SID, p, item, nil, nil)
		if err != nil {
			cancel()
			ok, data = false, false
			break
		}
		g.wg.Add(1)
		go func() {
			defer g.wg.Done()
			defer cancel()
			err := wait()
			if err != nil {
				log.Printf("socket_subscription_failed stage=install kind=%s", failureKind(err))
			}
			g.replyControl(r, err == nil, err == nil)
		}()
		return
	case "runner_subscribe_batch":
		if p != nil && g.runner != nil && g.subscriptionRunning != nil &&
			len(r.Subscriptions) > 0 && len(r.Subscriptions) <= 200 {
			g.subscribeStatusBatch(r, p)
			return
		}
		ok = false
	case "runner_unsubscribe":
		if g.runner != nil {
			g.runner.Unsubscribe(r.SID, r.SessionID)
		}
		data = true
	case "participants":
		members := []map[string]string{}
		g.mu.RLock()
		for sid, p := range g.peers {
			if p.receivesRelay() && p.hasRoom(r.Room) {
				members = append(members, map[string]string{"sid": sid, "user_id": p.user, "worker": p.pythonWorker()})
			}
		}
		g.mu.RUnlock()
		data = members
	case "barrier":
		data = true
	case "evict":
		value, err := decode(r.Args)
		args, valid := value.([]any)
		if err != nil || !valid {
			g.resync()
			return
		}
		g.mu.RLock()
		for _, p := range g.peers {
			if p.user == r.UserID && p.hasRoom(r.Room) {
				p.leave(r.Room)
				_ = p.emit("room:evicted", args...)
			}
		}
		g.mu.RUnlock()
		data = true
	case "join":
		if p == nil {
			ok = false
		} else {
			members, err := g.members(r.Room)
			if err != nil || (members != nil && !members[p.user]) {
				ok = false
			} else {
				p.join(r.Room)
				data = true
			}
		}
	case "leave":
		if p != nil {
			p.leave(r.Room)
		}
		data = true
	case "rooms":
		if p == nil {
			ok = false
		} else {
			rooms := []string{}
			for _, room := range p.rooms() {
				rooms = append(rooms, string(room))
			}
			data = rooms
		}
	case "connected":
		data = p != nil
	case "disconnect":
		if p != nil {
			p.close()
		}
		data = true
	default:
		ok = false
	}
	g.replyControl(r, ok, data)
}

func (g *Gateway) replyControl(r record, ok bool, data any) {
	if r.RequestID != "" {
		reply, _ := json.Marshal(map[string]any{"ok": ok, "data": data})
		key := prefix + "reply:" + r.RequestID
		attempts, timeout := 1, 2*time.Second
		if r.Op == "runner_subscribe" {
			// Retry only the same reply, never install a second subscription.
			attempts, timeout = 2, 400*time.Millisecond
		}
		for attempt := 1; attempt <= attempts; attempt++ {
			ctx, cancel := context.WithTimeout(g.ctx, timeout)
			pipe := g.redis.TxPipeline()
			pipe.RPush(ctx, key, reply)
			pipe.Expire(ctx, key, 10*time.Second)
			_, err := pipe.Exec(ctx)
			cancel()
			if err == nil {
				return
			}
			log.Printf("socket_control_reply op=%s attempt=%d kind=%s", r.Op, attempt, failureKind(err))
			if g.ctx.Err() != nil {
				return
			}
		}
	}
}

// Existing leases are extended in place. A snapshot taken before detach must
// never recreate a sid or extend another owner's lease.
const renewLease = `
if redis.call("GET", KEYS[1]) ~= ARGV[1] then
    return 0
end
redis.call("EXPIRE", KEYS[1], ARGV[2])
if ARGV[3] ~= "" then
    if redis.call("SISMEMBER", KEYS[2], ARGV[3]) == 0 then
        return -1
    end
    redis.call("EXPIRE", KEYS[2], ARGV[2])
end
return 1
`

func (g *Gateway) heartbeat() {
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-g.ctx.Done():
			return
		case <-ticker.C:
			g.renewPeers()
		}
	}
}

func (g *Gateway) renewPeers() {
	type renewal struct {
		peer    *peer
		binding *pythonBinding
		result  *redis.Cmd
	}
	ctx, cancel := context.WithTimeout(g.ctx, 4*time.Second)
	pipe := g.redis.Pipeline()
	pipe.Set(ctx, prefix+"instance:"+g.instance, "1", lease)
	g.mu.RLock()
	peers := make(map[string]renewal, len(g.peers))
	for sid, p := range g.peers {
		binding := p.python.Load()
		worker := ""
		if binding != nil && binding.generation != "" {
			worker = binding.worker
		}
		result := pipe.Eval(ctx, renewLease, []string{prefix + "sid:" + sid, prefix + "workers:" + sid}, p.leaseValue, int(lease.Seconds()), worker)
		peers[sid] = renewal{p, binding, result}
	}
	g.mu.RUnlock()
	_, _ = pipe.Exec(ctx)
	cancel()

	byWorker := map[string][]string{}
	for sid, entry := range peers {
		status, err := entry.result.Int()
		if err != nil {
			continue
		}
		if status <= 0 {
			entry.peer.close()
			continue
		}
		if entry.binding != nil && entry.binding.generation != "" {
			byWorker[entry.binding.worker] = append(byWorker[entry.binding.worker], sid)
		}
	}
	ctx, cancel = context.WithTimeout(g.ctx, 2*time.Second)
	defer cancel()
	var checks sync.WaitGroup
	for worker, sids := range byWorker {
		checks.Go(func() {
			var response struct {
				Generation string   `json:"generation"`
				Missing    []string `json:"missing"`
			}
			err := g.call(ctx, worker, "heartbeat", map[string]any{"sids": sids}, &response)
			if err != nil && !workerDialFailed(err) {
				return
			}
			missing := make(map[string]bool, len(response.Missing))
			for _, sid := range response.Missing {
				missing[sid] = true
			}
			for _, sid := range sids {
				entry := peers[sid]
				if err != nil || missing[sid] || entry.binding.generation != response.Generation {
					entry.peer.close()
				}
			}
		})
	}
	checks.Wait()
}
