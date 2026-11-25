package socketiogateway

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/redis/go-redis/v9"
)

// BusinessHandler runs an event's domain operation in Go. Identity is
// established at connect; the handler still authorizes the target resource.
// ErrPythonBusiness selects a retained device/replay capability, never a saved session owner.
var ErrPythonBusiness = errors.New("retained Python business capability")

type BusinessHandler func(context.Context, Identity, []any) (any, error)

type publicSocketEventKey struct{}

// IsPublicSocketEvent reports whether dispatch came through the public Socket.IO
// connection, rather than application transport or a direct internal call.
func IsPublicSocketEvent(ctx context.Context) bool {
	public, _ := ctx.Value(publicSocketEventKey{}).(bool)
	return public
}

// ConfigureBusiness is called during assembly, before accepting connections.
func (g *Gateway) ConfigureBusiness(handlers map[string]BusinessHandler) {
	g.business = handlers
}

// Keep this script identical to socketio_bridge.py::_APPEND. The index stores
// cumulative byte offsets, so retention never scans or decodes message bodies.
// Missing accounting starts a fresh relay cache; lagging readers detect the
// gap through the existing prev/tail chain and refresh authoritative state.
var appendBusinessRecord = redis.NewScript(`
local prev = redis.call('GET', KEYS[2]) or '0-0'
local last = redis.call('ZREVRANGE', KEYS[3], 0, 0, 'WITHSCORES')
local offset = 0
if #last == 0 then
    redis.call('XTRIM', KEYS[1], 'MAXLEN', '=', 0)
else
    offset = tonumber(last[2])
end
local id = redis.call('XADD', KEYS[1], 'MAXLEN', ARGV[2], '*', 'prev', prev, 'record', ARGV[4])
offset = offset + string.len(ARGV[4]) + 256
redis.call('ZADD', KEYS[3], offset, id)
redis.call('ZREMRANGEBYRANK', KEYS[3], 0, -tonumber(ARGV[2]) - 1)
local first = redis.call('ZRANGEBYSCORE', KEYS[3], offset - tonumber(ARGV[1]), '+inf', 'WITHSCORES', 'LIMIT', 0, 1)
redis.call('XTRIM', KEYS[1], 'MINID', '=', first[1])
redis.call('ZREMRANGEBYSCORE', KEYS[3], '-inf', '(' .. first[2])
redis.call('SET', KEYS[2], id)
redis.call('EXPIRE', KEYS[1], ARGV[3])
redis.call('EXPIRE', KEYS[3], ARGV[3])
return id
`)

const relayMaxBytes = 64 << 20
const relayMaxRecords = 4096
const relayIdleSeconds = 60

// EmitRoom uses the existing ordered relay so every gateway replica receives
// the committed change and applies its normal room membership checks.
func (g *Gateway) EmitRoom(ctx context.Context, event, room string, payload any) error {
	return g.emit(ctx, event, room, payload)
}

// EmitAll delivers a deployment-wide event through the same replica relay.
func (g *Gateway) EmitAll(ctx context.Context, event string, payload any) error {
	return g.emit(ctx, event, nil, payload)
}

func (g *Gateway) emit(ctx context.Context, event string, to any, payload any) error {
	raw, e := json.Marshal(record{Op: "emit", Event: event, To: to, Args: encode([]any{payload})})
	if e != nil {
		return e
	}
	return appendBusinessRecord.Run(ctx, g.redis, []string{prefix + "out", prefix + "tail", prefix + "out:retention"}, relayMaxBytes, relayMaxRecords, relayIdleSeconds, string(raw)).Err()
}

// PendingBusiness begins under ordered event delivery, then waits independently
// so a stop event can cancel a long input preparation on the same connection.
type PendingBusiness struct{ Wait func() (any, error) }
